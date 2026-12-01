"""Storage stats and housekeeping: orphan cleanup and thumbnail regeneration."""
import os
import shutil
from pathlib import Path

from flask import Blueprint

from ..catalog import invalidate_images_cache
from ..config import DATABASE, DOWNLOAD_FOLDER, THUMBNAIL_FOLDER, TRASH_FOLDER, UPLOAD_FOLDER
from ..db import FILENAME_TABLES, STANDALONE_TAG_FILENAME, TRASH_PREFIX, dissolve_small_groups, get_db
from ..media import read_dimensions, walk_active_files
from ..thumbnails import PREVIEWS_DIR, VIDEO_THUMBNAILS, preview_rel_path_for, thumb_rel_path_for
from ..trash import key_prefix
from .downloads import ACTIVE, ACTIVE_SQL

bp = Blueprint('maintenance', __name__)


def _dir_size(path, skip_hidden=True):
    if not path.exists():
        return 0
    total = 0
    stack = [str(path)]
    while stack:
        root = stack.pop()
        try:
            with os.scandir(root) as entries:
                for entry in entries:
                    if skip_hidden and entry.name.startswith('.'):
                        continue
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(entry.path)
                        elif entry.is_file(follow_symlinks=False):
                            total += entry.stat(follow_symlinks=False).st_size
                    except OSError:
                        continue
        except OSError:
            continue
    return total


@bp.get('/storage')
def storage_stats():
    thumbs_total = _dir_size(THUMBNAIL_FOLDER, skip_hidden=False)
    previews = _dir_size(THUMBNAIL_FOLDER / PREVIEWS_DIR, skip_hidden=False)
    db_size = sum(p.stat().st_size for suffix in ('', '-wal', '-shm')
                  if (p := DATABASE.with_name(DATABASE.name + suffix)).exists())
    sizes = {
        'images': _dir_size(UPLOAD_FOLDER),
        'thumbnails': thumbs_total - previews,
        'previews': previews,
        'trash': _dir_size(TRASH_FOLDER, skip_hidden=False),
        'database': db_size,
    }
    return {**sizes, 'total': sum(sizes.values())}


@bp.post('/maintenance/reset-thumbnails')
def reset_thumbnails():
    """Delete every thumbnail so it is made again, and read every file's dimensions again."""
    purged = 0
    if THUMBNAIL_FOLDER.exists():
        for p in THUMBNAIL_FOLDER.rglob('*'):
            if p.is_file() and not p.name.startswith('.'):
                try:
                    p.unlink()
                    purged += 1
                except FileNotFoundError:
                    pass
    # Read here, while the button waits, not left to the next listing: running ffprobe on every
    # video there would outlast the browser's 15 s wait for the library
    dimensions = []
    for path, rel_path, _st in walk_active_files():
        w, h = read_dimensions(path, rel_path)
        dimensions.append((w or 0, h or 0, rel_path))
    with get_db() as conn:
        conn.executemany('UPDATE image_metadata SET width = ?, height = ? WHERE filename = ?', dimensions)
        conn.commit()
    invalidate_images_cache()
    return {'success': True, 'thumbnails_purged': purged}


def _still_exists_on_disk(filename):
    """Re-check a candidate orphan against disk so files added/moved mid-cleanup are never wiped."""
    if filename.startswith(TRASH_PREFIX):
        rest = filename[len(TRASH_PREFIX):]
        # Trash names may contain ':'; check every candidate prefix against TRASH_FOLDER.
        for i, c in enumerate(rest):
            if c == ':' and i > 0 and (TRASH_FOLDER / rest[:i]).is_file():
                return True
        return False
    return (UPLOAD_FOLDER / filename).is_file()


def _thumb_source_exists(rel):
    if rel.startswith(f'{PREVIEWS_DIR}/'):
        return (UPLOAD_FOLDER / rel.removeprefix(f'{PREVIEWS_DIR}/')).is_file()
    if rel.startswith(f'{VIDEO_THUMBNAILS}/'):
        rel = rel.removeprefix(f'{VIDEO_THUMBNAILS}/')
    return (UPLOAD_FOLDER / rel).is_file()


@bp.post('/maintenance/cleanup')
def cleanup_orphans():
    """Remove DB rows and thumbnails whose media file (active or trashed) no longer exists."""
    active_files = {rel for _path, rel, _st in walk_active_files()}
    active_thumbs = {thumb_rel_path_for(rel) for rel in active_files}
    active_previews = {preview_rel_path_for(rel) for rel in active_files}
    trash_files = {f.name for f in TRASH_FOLDER.iterdir() if f.is_file() and not f.name.startswith('.')} if TRASH_FOLDER.exists() else set()
    trash_thumbs = {thumb_rel_path_for(f'.trash/{name}') for name in trash_files}

    trash_prefixes = {key_prefix(name) for name in trash_files}

    def is_valid(filename, table):
        if table == 'tags' and filename == STANDALONE_TAG_FILENAME:
            return True
        if filename.startswith(TRASH_PREFIX):
            # Trash names may contain ':', so try every ':' as the end of the prefix.
            if any(filename[:i + 1] in trash_prefixes for i, c in enumerate(filename) if c == ':'):
                return True
            return _still_exists_on_disk(filename)
        return filename in active_files or _still_exists_on_disk(filename)

    orphaned_rows = {}
    with get_db() as conn:
        for table in FILENAME_TABLES:
            rows = conn.execute(f'SELECT DISTINCT filename FROM {table}').fetchall()
            orphans = [row['filename'] for row in rows if not is_valid(row['filename'], table)]
            conn.executemany(f'DELETE FROM {table} WHERE filename = ?', [(o,) for o in orphans])
            orphaned_rows[table] = len(orphans)
        rows = conn.execute('SELECT group_id, filename FROM image_groups').fetchall()
        orphans = [row for row in rows if row['filename'] not in active_files and not _still_exists_on_disk(row['filename'])]
        conn.executemany('DELETE FROM image_groups WHERE filename = ?', [(row['filename'],) for row in orphans])
        dissolve_small_groups(conn, {row['group_id'] for row in rows})
        orphaned_rows['image_groups'] = len(orphans)
        active_downloads = {row['id'] for row in conn.execute(
            f'SELECT id FROM downloads WHERE status IN ({ACTIVE_SQL})', ACTIVE)}
        conn.commit()

    orphaned_thumbs = 0
    if THUMBNAIL_FOLDER.exists():
        for p in THUMBNAIL_FOLDER.rglob('*'):
            if not p.is_file() or p.name.startswith('.'):
                continue
            rel = p.relative_to(THUMBNAIL_FOLDER).as_posix()
            if rel not in active_thumbs and rel not in trash_thumbs and rel not in active_previews \
                    and not _thumb_source_exists(rel):
                p.unlink(missing_ok=True)
                orphaned_thumbs += 1

    if DOWNLOAD_FOLDER.exists():
        for entry in DOWNLOAD_FOLDER.iterdir():
            if entry.is_dir() and entry.name not in active_downloads:
                shutil.rmtree(entry, ignore_errors=True)

    invalidate_images_cache()
    return {'success': True, 'orphaned_db_entries': orphaned_rows, 'orphaned_thumbnails': orphaned_thumbs}
