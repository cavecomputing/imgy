"""600x600 JPEG thumbnails and 2400x2400 WebP display previews, cached lazily on disk."""
import contextlib
import logging
import os
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageOps

from .config import THUMBNAIL_FOLDER
from .media import (IMAGE_FORMATS, allowed_file, is_video, normalize_active_filename,
                    normalize_trash_filename, relative_to_base, resolved_base, safe_path)

logger = logging.getLogger(__name__)

THUMBNAIL_SIZE = (600, 600)
PREVIEW_SIZE = (2400, 2400)
PREVIEW_MIN_BYTES = 1_500_000
VIDEO_THUMBNAILS = '.video'  # subfolder of THUMBNAIL_FOLDER
PREVIEWS_DIR = '.previews'   # subfolder of THUMBNAIL_FOLDER


def thumb_rel_path_for(rel_path):
    """Thumbnail path for a media path. Every thumbnail is a JPEG, whatever its name says.

    Video thumbnails go under '.video/'. No media file can live in a hidden folder, so they
    never collide with an image's thumbnail.
    """
    if is_video(rel_path):
        return f'{VIDEO_THUMBNAILS}/{rel_path}'
    return rel_path


def preview_rel_path_for(rel_path):
    """Display-preview cache path for an active image. Every preview is a WebP."""
    return f'{PREVIEWS_DIR}/{rel_path}'


def _source(rel_path):
    """(normalized path, absolute path) of an active media file or a '.trash/<name>' entry."""
    if rel_path.startswith('.trash/'):
        name, path = normalize_trash_filename(rel_path.removeprefix('.trash/'), require_exists=True)
        if not allowed_file(name):
            raise FileNotFoundError(rel_path)
        return f'.trash/{name}', path
    return normalize_active_filename(rel_path, require_exists=True)


def get_or_create_thumbnail(rel_path):
    """Return the thumbnail's path relative to THUMBNAIL_FOLDER, or None if it can't be made."""
    try:
        rel_path, source_path = _source(rel_path)
        thumb_path = safe_path(THUMBNAIL_FOLDER, thumb_rel_path_for(rel_path))
        t_rel = relative_to_base(THUMBNAIL_FOLDER, thumb_path)
    except (ValueError, FileNotFoundError):
        return None
    if thumb_path.exists() and thumb_path.stat().st_mtime >= source_path.stat().st_mtime:
        return t_rel

    tmp_path = None
    try:
        thumb_path.parent.mkdir(parents=True, exist_ok=True)
        # Unique per request so concurrent requests don't clobber each other, and short so long
        # filenames still fit. The .jpg suffix tells ffmpeg what to write.
        fd, tmp_name = tempfile.mkstemp(dir=thumb_path.parent, prefix='tmp', suffix='.jpg')
        os.fchmod(fd, 0o644)
        os.close(fd)
        tmp_path = Path(tmp_name)
        if is_video(rel_path):
            _video_frame(source_path, tmp_path)
        else:
            image_thumbnail(source_path, tmp_path)
        os.replace(tmp_path, thumb_path)
        return t_rel
    except Exception as e:
        logger.error(f'Thumbnail generation FAILED for {rel_path}: {e}')
        if tmp_path:
            with contextlib.suppress(OSError):
                tmp_path.unlink(missing_ok=True)
        return None


def image_thumbnail(source_path, dest, size=THUMBNAIL_SIZE):
    """Write an upright JPEG of the image, fitted within size, to dest (a path or a file object)."""
    with Image.open(source_path, formats=IMAGE_FORMATS) as img:
        icc = img.info.get('icc_profile')
        # Lets a big JPEG decode at 1/2 to 1/8 scale, as thumbnail() would on its own if
        # exif_transpose() didn't decode it first: 280 ms to 90 ms for a 24-megapixel photo.
        img.draft(None, (size[0] * 2, size[1] * 2))
        img = ImageOps.exif_transpose(img)
        if img.mode.startswith('I'):  # 16/32-bit grayscale, which JPEG can't store
            img = img.convert('I').point(lambda v: v / 256).convert('L')
        elif img.mode == 'CMYK':
            img = img.convert('RGB')
            icc = None  # it describes the CMYK inks, not the RGB picture this now is
        img.thumbnail(size, Image.Resampling.LANCZOS)
        if img.mode not in ('RGB', 'L'):
            img = img.convert('RGB')
        save_kwargs = {'quality': 82, 'optimize': True}
        if icc:
            save_kwargs['icc_profile'] = icc
        img.save(dest, 'JPEG', **save_kwargs)


def image_preview(source_path, dest, size=PREVIEW_SIZE):
    """Write an upright WebP display preview fitted within size, preserving alpha and ICC profile.

    Returns False when the original should be served directly (animated or already compact).
    """
    with Image.open(source_path, formats=IMAGE_FORMATS) as img:
        if getattr(img, 'is_animated', False) and getattr(img, 'n_frames', 1) > 1:
            return False
        # Within size, only a heavy file gets one, and never a PNG or WebP: the viewer can't tell
        # the animated ones apart, so it asks for none of them (needsPreview() in lightbox.js)
        if max(img.size) <= max(size) and (
                img.format in ('PNG', 'WEBP') or source_path.stat().st_size <= PREVIEW_MIN_BYTES):
            return False
        icc = img.info.get('icc_profile')
        img.draft(None, (size[0] * 2, size[1] * 2))
        img = ImageOps.exif_transpose(img)
        if img.mode.startswith('I'):
            img = img.convert('I').point(lambda v: v / 256).convert('L').convert('RGB')
        elif img.mode == 'CMYK':
            img = img.convert('RGB')
            icc = None  # as in image_thumbnail()
        elif img.mode in ('RGBA', 'LA') or (img.mode == 'P' and 'transparency' in img.info):
            img = img.convert('RGBA')
        elif img.mode != 'RGB':
            img = img.convert('RGB')
        img.thumbnail(size, Image.Resampling.LANCZOS)
        save_kwargs = {'quality': 88, 'method': 2}
        if icc:
            save_kwargs['icc_profile'] = icc
        img.save(dest, 'WEBP', **save_kwargs)
        return True


def get_or_create_preview(rel_path):
    """Return ('preview', path relative to THUMBNAIL_FOLDER) or ('original', active rel_path), or None."""
    try:
        rel_path, source_path = normalize_active_filename(rel_path, require_exists=True)
    except (ValueError, FileNotFoundError):
        return None
    if is_video(rel_path):
        return ('original', rel_path)
    try:
        preview_path = safe_path(THUMBNAIL_FOLDER, preview_rel_path_for(rel_path))
        p_rel = relative_to_base(THUMBNAIL_FOLDER, preview_path)
    except ValueError:
        return ('original', rel_path)
    if preview_path.exists() and preview_path.stat().st_mtime >= source_path.stat().st_mtime:
        return ('preview', p_rel)

    tmp_path = None
    try:
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(dir=preview_path.parent, prefix='tmp', suffix='.webp')
        os.fchmod(fd, 0o644)
        os.close(fd)
        tmp_path = Path(tmp_name)
        if not image_preview(source_path, tmp_path):
            tmp_path.unlink(missing_ok=True)
            return ('original', rel_path)
        os.replace(tmp_path, preview_path)
        return ('preview', p_rel)
    except Exception as e:
        logger.error(f'Preview generation FAILED for {rel_path}: {e}')
        if tmp_path:
            with contextlib.suppress(OSError):
                tmp_path.unlink(missing_ok=True)
        return ('original', rel_path)


def _video_frame(source_path, dest):
    """Grab a frame 2% into the video (or at 1s / 0s if the duration is unknown or very short)."""
    seek = '1'
    try:
        probe = subprocess.run(
            ['ffprobe', '-v', 'error', '-show_entries', 'format=duration',
             '-of', 'default=noprint_wrappers=1:nokey=1', str(source_path)],
            capture_output=True, text=True, timeout=10,
        )
        seek = str(float(probe.stdout.strip()) * 0.02)
    except Exception:
        pass
    scale = f'scale={THUMBNAIL_SIZE[0]}:{THUMBNAIL_SIZE[1]}:force_original_aspect_ratio=decrease'
    for pos in (seek, '0') if seek != '0' else ('0',):
        result = subprocess.run(
            ['ffmpeg', '-y', '-ss', pos, '-i', str(source_path), '-vframes', '1',
             '-vf', scale, str(dest)],
            capture_output=True, timeout=30,
        )
        if result.returncode == 0 and dest.exists() and dest.stat().st_size > 0:
            return
    raise RuntimeError('ffmpeg failed to extract a video thumbnail')


def _unlink_cached(cache_rel_path):
    """Delete one cached file under THUMBNAIL_FOLDER and any directories that leaves empty."""
    try:
        cache_path = safe_path(THUMBNAIL_FOLDER, cache_rel_path)
    except ValueError:
        return
    if not cache_path.exists():
        return
    root = resolved_base(THUMBNAIL_FOLDER)
    try:
        cache_path.unlink()
        parent = cache_path.parent
        while parent != root and not any(parent.iterdir()):
            parent.rmdir()
            parent = parent.parent
    except Exception as e:
        logger.error(f'Failed to delete cached media {cache_rel_path}: {e}')


def delete_thumbnail(rel_path):
    """Delete a media file's thumbnail (and display preview, if any) and empty parent folders."""
    _unlink_cached(thumb_rel_path_for(rel_path))
    if not rel_path.startswith('.trash/') and not is_video(rel_path):
        _unlink_cached(preview_rel_path_for(rel_path))
