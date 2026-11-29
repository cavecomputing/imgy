"""Listing, renaming, reordering, trashing, uploading, replacing, and exporting media files."""
import json
import logging
import math
import mimetypes
import os
import tempfile
import time
import uuid
import zipfile
from pathlib import Path

from flask import Blueprint, Response, abort, jsonify, request
from PIL import ExifTags, Image
from werkzeug.datastructures import FileStorage
from werkzeug.utils import secure_filename

from ..catalog import images_packed, invalidate_images_cache, media_urls
from ..config import MAX_BULK_FILES, UPLOAD_FOLDER
from ..db import TRASH_PREFIX, clear_filename, get_db, rename_filename
from ..media import ALLOWED_EXTENSIONS, IMAGE_FORMATS, allowed_file, is_video, normalize_active_filename, read_dimensions
from ..thumbnails import delete_thumbnail
from ..trash import move_to_trash
from ..views import versioned
from .common import active_file, active_files, json_body
from .tags import request_tags

logger = logging.getLogger(__name__)

bp = Blueprint('images', __name__)


@bp.get('/images')
def list_images():
    listing, gzipped, etag = images_packed()
    if request.accept_encodings['gzip']:
        response = Response(gzipped, mimetype='application/json', headers={'Content-Encoding': 'gzip'})
    else:
        response = Response(listing, mimetype='application/json')
    response.vary.add('Accept-Encoding')
    # Weak: the gzipped and plain bodies differ in bytes, not in content
    response.set_etag(etag, weak=True)
    response.cache_control.no_cache = True
    return response.make_conditional(request)


@bp.delete('/images/<path:filename>')
def trash_image(filename):
    filename, _path = active_file(filename)
    with get_db() as conn:
        try:
            move_to_trash(conn, filename)
        except FileNotFoundError:  # trashed by another request in the meantime
            abort(404, 'File not found')
        conn.commit()
    invalidate_images_cache()
    return {'success': True}


@bp.post('/images/bulk-trash')
def bulk_trash():
    filenames = json_body().get('filenames', [])
    if not isinstance(filenames, list):
        abort(400, 'Filenames must be a list')
    if len(filenames) > MAX_BULK_FILES:
        abort(400, f'Too many files (max {MAX_BULK_FILES})')
    count = 0
    errors = []
    with get_db() as conn:
        for filename in filenames:
            try:
                move_to_trash(conn, filename)
                count += 1
            except ValueError:
                errors.append({'filename': filename, 'error': 'Invalid path'})
            except FileNotFoundError:
                errors.append({'filename': filename, 'error': 'File not found'})
            except Exception as e:
                logger.error(f'Failed to trash {filename}: {e}')
                errors.append({'filename': filename, 'error': 'Internal error'})
        conn.commit()
    invalidate_images_cache()
    return {'success': not errors, 'count': count, 'errors': errors}, (207 if errors else 200)


@bp.post('/images/rename')
def rename_image():
    """Rename a file in place. Only the name changes; the directory and extension are kept."""
    data = json_body()
    old_filename, new_name = data.get('old_filename'), data.get('new_name')
    if not isinstance(old_filename, str) or not isinstance(new_name, str) or not old_filename or not new_name:
        abort(400, 'old_filename and new_name required')
    stem = Path(new_name).name
    if Path(stem).suffix.lower() in ALLOWED_EXTENSIONS:  # "photo.jpg" -> "photo", but keep "v1.2"
        stem = stem.removesuffix(Path(stem).suffix)
    if not stem.strip():
        abort(400, 'Invalid filename')
    old_filename, old_path = active_file(old_filename)
    new_filename = str(Path(old_filename).parent / f'{stem}{old_path.suffix}')
    if new_filename.startswith(TRASH_PREFIX):
        abort(400, f'Names starting with "{TRASH_PREFIX}" are reserved')
    try:
        new_filename, new_path = normalize_active_filename(new_filename)
    except ValueError:
        abort(400, 'Invalid destination path')
    if new_path.exists():
        abort(409, 'A file with that name already exists')

    old_path.rename(new_path)
    with get_db() as conn:
        clear_filename(conn, new_filename)
        rename_filename(conn, old_filename, new_filename, include_groups=True)
        conn.commit()
    delete_thumbnail(old_filename)
    # A file deleted outside Imgy leaves its thumbnail, which would pass for this one's: the
    # rename keeps the file's mtime, and a thumbnail newer than its source counts as fresh
    delete_thumbnail(new_filename)
    invalidate_images_cache()
    return {'success': True, 'new_filename': new_filename, **media_urls(new_filename, new_path.stat())}


@bp.post('/images/replace')
def replace_image():
    """Swap a file's contents for an uploaded file. Tags, favorite, group and place stay with it.

    The name stays too, except that the extension follows the new file (a PNG upscaled to a JPEG).
    """
    file = request.files.get('image')
    if not file:
        abort(400, 'No file uploaded')
    if not allowed_file(file.filename or ''):
        abort(400, 'Unsupported file type')
    filename, old_path = active_file(request.form.get('filename'))
    suffix = Path(file.filename).suffix
    if suffix.lower() == old_path.suffix.lower():
        suffix = old_path.suffix
    new_filename, new_path = str(Path(filename).with_suffix(suffix)), old_path.with_suffix(suffix)
    if new_path != old_path and new_path.exists():
        abort(409, 'A file with that name already exists')

    # Written beside the file under a name listings skip, then moved over it in one step.
    fd, tmp_name = tempfile.mkstemp(dir=old_path.parent, prefix='.replace-')
    os.fchmod(fd, 0o644)
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        file.save(tmp_path)
        width, height = read_dimensions(tmp_path, new_filename)
        if width is None:
            abort(400, 'Could not read the new file')
        os.replace(tmp_path, new_path)
    finally:
        tmp_path.unlink(missing_ok=True)
    if new_path != old_path:
        old_path.unlink()

    with get_db() as conn:
        if new_filename != filename:
            clear_filename(conn, new_filename)
            rename_filename(conn, filename, new_filename, include_groups=True)
        conn.execute('UPDATE image_metadata SET width = ?, height = ? WHERE filename = ?', (width, height, new_filename))
        conn.commit()
    delete_thumbnail(filename)
    if new_filename != filename:
        delete_thumbnail(new_filename)
    invalidate_images_cache()
    st = new_path.stat()
    return {'success': True, 'new_filename': new_filename, **media_urls(new_filename, st),
            'width': width, 'height': height, 'size': st.st_size}


@bp.post('/images/reorder')
def reorder_images():
    """Store the custom gallery order: the files the client lists, in the order they should appear.

    The client lists every file it shows, so there is no limit. A file left out keeps its old
    position, or none, and then shows first until it is placed.
    """
    filenames = active_files(json_body().get('filenames', []), None, '', must_exist=False)
    with get_db() as conn:
        conn.executemany('UPDATE image_metadata SET position = ? WHERE filename = ?', enumerate(filenames))
        conn.commit()
    invalidate_images_cache()
    return {'success': True}


@bp.post('/upload')
def upload():
    files = request.files.getlist('images')
    if not files and request.mimetype != 'multipart/form-data' and request.content_length:
        # The body is the file itself, as an iOS Shortcut sends it with Request Body set to File.
        # It comes without a name, so the content type picks the extension. Streamed to disk, as
        # a video can be several GB.
        extension = mimetypes.guess_extension(request.mimetype) or ''
        files = [FileStorage(request.stream, filename=f'upload_{uuid.uuid4().hex[:8]}{extension}')]
    if not files:
        abort(400, 'No files uploaded')
    # A tag prompt left empty (the Shortcut's ?tags=) sends a blank value, which means no tag.
    tags = request_tags([tag for tag in request.form.getlist('tags') + request.args.getlist('tags') if tag.strip()])

    uploaded = []
    skipped = []
    for file in files:
        original_filename = file.filename or ''
        if not file:
            skipped.append({'filename': original_filename, 'reason': 'Empty upload'})
            continue
        if not allowed_file(original_filename):
            skipped.append({'filename': original_filename, 'reason': 'Unsupported file type'})
            continue
        uploaded.append(add_to_library(original_filename, file.save, tags))

    if not uploaded:
        return {
            'success': False,
            'error': 'No supported files uploaded',
            'count': 0,
            'uploaded': [],
            'skipped': skipped,
        }, 400

    invalidate_images_cache()
    return {'success': True, 'count': len(uploaded), 'uploaded': uploaded, 'skipped': skipped}


def add_to_library(original_filename, save, tags):
    """Add a new file named after original_filename (made safe and unique) with these tags.

    save(path) writes the bytes. Used by uploads and by URL downloads (api/downloads.py)."""
    # secure_filename drops non-ASCII characters, which can leave nothing of the name.
    stem = secure_filename(Path(original_filename).stem) or f'upload_{uuid.uuid4().hex[:8]}'
    # Write to a hidden temp file first so listings never see a 0-byte or half-written upload.
    fd, tmp_name = tempfile.mkstemp(dir=UPLOAD_FOLDER, prefix='.upload-')
    os.fchmod(fd, 0o644)
    os.close(fd)
    tmp_path = Path(tmp_name)
    filepath = None
    placed = False
    try:
        save(tmp_path)
        w, h = read_dimensions(tmp_path, original_filename)
        filepath = _reserve_upload_path(f'{stem}{Path(original_filename).suffix}')
        # Drop rows left by a deleted file with this name now, before the new file shows up in
        # listings, so nothing added to it while the upload runs is lost.
        with get_db() as conn:
            clear_filename(conn, filepath.name)
            conn.commit()
        os.replace(tmp_path, filepath)
        placed = True
    except BaseException:
        if filepath and not placed:
            filepath.unlink(missing_ok=True)
        raise
    finally:
        tmp_path.unlink(missing_ok=True)
    created_at = time.time()
    # Write this file's rows now, so a later file that fails to save doesn't lose its tags.
    # A listing that ran during the upload may already have added a metadata row for it.
    with get_db() as conn:
        conn.execute('''
            INSERT INTO image_metadata (filename, created_at, width, height) VALUES (?, ?, ?, ?)
            ON CONFLICT(filename) DO UPDATE SET
                created_at = excluded.created_at, width = excluded.width, height = excluded.height
        ''', (filepath.name, created_at, w or 0, h or 0))
        conn.executemany('INSERT OR IGNORE INTO tags (filename, tag) VALUES (?, ?)',
                         [(filepath.name, tag) for tag in tags])
        conn.commit()
    return {'filename': filepath.name, 'modified': created_at}


def _reserve_upload_path(filename):
    """Atomically claim UPLOAD_FOLDER/filename, appending _1, _2, ... if it is taken."""
    stem, suffix = Path(filename).stem, Path(filename).suffix
    path = UPLOAD_FOLDER / filename
    counter = 1
    while True:
        try:
            os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
            return path
        except FileExistsError:
            path = UPLOAD_FOLDER / f'{stem}_{counter}{suffix}'
            counter += 1


def _number(value):
    """An EXIF number as a float, or None when missing or unusable (cameras write 0/0 for unknown)."""
    try:
        number = float(value)
    except (TypeError, ValueError, ZeroDivisionError):
        return None
    return number if math.isfinite(number) else None


@bp.get('/exif/<path:filename>')
def get_exif(filename):
    """A few display-ready EXIF fields. Returns {} for videos, missing files, or unreadable EXIF."""
    filename, path = active_file(filename, must_exist=False)
    if not path.exists():
        return {}
    if is_video(filename):
        return versioned(jsonify({}))
    try:
        with Image.open(path, formats=IMAGE_FORMATS) as img:
            # PNG's getexif() decodes the full image unless the EXIF chunk precedes the pixel data.
            if img.format == 'PNG' and 'exif' not in img.info:
                return versioned(jsonify({}))
            raw = img.getexif()
            # Camera settings and the capture date live in the Exif sub-IFD, not IFD0.
            exif = {**raw, **raw.get_ifd(ExifTags.IFD.Exif)}
        if not exif:
            return versioned(jsonify({}))
        tag = ExifTags.Base
        result = {}
        taken = exif.get(tag.DateTimeOriginal) or exif.get(tag.DateTime)
        if taken:
            result['date'] = str(taken)
        make = str(exif.get(tag.Make, '')).strip()
        model = str(exif.get(tag.Model, '')).strip()
        if model:
            # Many cameras already include the make in the model name
            result['camera'] = model if make and make in model else f'{make} {model}'.strip()
        focal_length = _number(exif.get(tag.FocalLength))
        if focal_length is not None:
            result['focal_length'] = f'{focal_length:.0f}mm'
        f_number = _number(exif.get(tag.FNumber))
        if f_number is not None:
            result['aperture'] = f'f/{f_number:.1f}'
        exposure = _number(exif.get(tag.ExposureTime))
        if exposure is not None:
            result['shutter'] = f'1/{round(1 / exposure)}s' if 0 < exposure < 1 else f'{exposure:.1f}s'
        iso = exif.get(tag.ISOSpeedRatings)
        if isinstance(iso, tuple):
            iso = iso[0] if iso else None
        if iso is not None:
            result['iso'] = f'ISO {iso}'
        return versioned(jsonify(result))
    except Exception as e:
        logger.error(f'EXIF read error for {filename}: {e}')
        return {}


class _ZipStream:
    """A write-only file for zipfile that hands over what has been written so far."""

    def __init__(self):
        self.pending = bytearray()

    def write(self, data):
        self.pending += data
        return len(data)

    def flush(self):
        pass

    def take(self):
        data = bytes(self.pending)
        self.pending.clear()
        return data


@bp.post('/download-zip')
def download_zip():
    """Stream a ZIP of the files in the form field `filenames`, a JSON list.

    It is built while it is sent and the browser saves it as it arrives (selection.js posts a form),
    so neither side holds the whole archive: 500 videos would be gigabytes.
    """
    try:
        filenames = json.loads(request.form.get('filenames', '[]'))
    except ValueError:
        abort(400, 'filenames must be a JSON list')
    filenames = active_files(filenames, MAX_BULK_FILES, f'Too many files (max {MAX_BULK_FILES})')
    if not filenames:
        abort(400, 'No files specified')

    def stream():
        out = _ZipStream()
        # Media is already compressed, so deflating it only costs time.
        with zipfile.ZipFile(out, 'w', zipfile.ZIP_STORED) as zf:
            for filename in filenames:
                path = UPLOAD_FOLDER / filename
                with open(path, 'rb') as source, zf.open(zipfile.ZipInfo.from_file(path, filename), 'w') as entry:
                    while chunk := source.read(1 << 20):
                        entry.write(chunk)
                        yield out.take()
        yield out.take()

    return Response(stream(), mimetype='application/zip',
                    headers={'Content-Disposition': 'attachment; filename="imgy_export.zip"'})
