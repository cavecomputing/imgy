"""Listing, restoring, and permanently deleting trashed files."""
from pathlib import Path

from flask import Blueprint, abort

from ..catalog import invalidate_images_cache
from ..config import THUMBNAIL_FOLDER, TRASH_FOLDER
from ..db import get_db
from ..media import normalize_active_filename
from ..thumbnails import VIDEO_THUMBNAILS, delete_thumbnail
from ..trash import (delete_trash_records, find_trash_record, key_prefix, move_exclusive,
                     parse_trash_name, restore_records)
from .common import trash_file

bp = Blueprint('trash', __name__)


def _visible_files(folder):
    if not folder.exists():
        return []
    return [f for f in folder.iterdir() if f.is_file() and not f.name.startswith('.')]


@bp.get('/trash')
def list_trash():
    items = []
    for f in _visible_files(TRASH_FOLDER):
        original_name, trash_date = parse_trash_name(f.name)
        try:
            size = f.stat().st_size
        except OSError:
            size = None
        items.append({'trash_name': f.name, 'original_name': original_name, 'trash_date': trash_date, 'size': size})
    items.sort(key=lambda item: item['trash_date'] or 0, reverse=True)
    return items


@bp.post('/trash/restore/<filename>')
def restore(filename):
    """Move a file back to its original path, along with its tags, favorite, and metadata."""
    filename, trash_path = trash_file(filename)
    with get_db() as conn:
        key, original = find_trash_record(conn, filename)
    try:
        original, dest = normalize_active_filename(original)
    except ValueError:
        abort(400, 'Invalid path')
    dest.parent.mkdir(parents=True, exist_ok=True)
    try:
        move_exclusive(trash_path, dest)
    except FileExistsError:
        abort(409, f'A file named "{Path(original).name}" already exists')
    except FileNotFoundError:
        abort(404, 'Trash file not found')
    try:
        with get_db() as conn:
            restore_records(conn, key, original)
            conn.commit()
    except BaseException:
        try:
            move_exclusive(dest, trash_path)
        except OSError:
            pass
        raise
    delete_thumbnail(original)
    delete_thumbnail(f'.trash/{filename}')
    invalidate_images_cache()
    return {'success': True}


@bp.delete('/trash/empty')
def empty_trash():
    removed = []
    for f in _visible_files(TRASH_FOLDER):
        try:
            f.unlink()
            removed.append(f.name)
        except FileNotFoundError:
            pass
    for folder in (THUMBNAIL_FOLDER / '.trash', THUMBNAIL_FOLDER / VIDEO_THUMBNAILS / '.trash'):
        for f in _visible_files(folder):
            f.unlink(missing_ok=True)
    if removed:
        with get_db() as conn:
            for name in removed:
                delete_trash_records(conn, key_prefix(name))
            conn.commit()
        invalidate_images_cache()
    return {'success': True}


@bp.delete('/trash/<filename>')
def delete_permanently(filename):
    filename, trash_path = trash_file(filename, must_exist=False)
    trash_path.unlink(missing_ok=True)
    delete_thumbnail(f'.trash/{filename}')
    with get_db() as conn:
        delete_trash_records(conn, key_prefix(filename))
        conn.commit()
    invalidate_images_cache()
    return {'success': True}
