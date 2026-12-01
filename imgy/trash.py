"""Soft delete.

A trashed file moves to TRASH_FOLDER as ``<time_ns>_<name>``. Its tags, favorite, and
metadata rows are kept but re-keyed to ``trash:<trash name>:<original path>`` so a restore
can put everything back. Group memberships are dropped.
"""
import errno
import os
import time
from pathlib import Path

from .config import TRASH_FOLDER
from .db import FILENAME_TABLES, TRASH_PREFIX, clear_filename, remove_from_groups, rename_filename
from .media import normalize_active_filename
from .thumbnails import delete_thumbnail

MAX_TRASH_NAME_BYTES = 240


def trash_key(trash_name, original_filename):
    return f'{TRASH_PREFIX}{trash_name}:{original_filename}'


def key_prefix(trash_name):
    """The start of every row key belonging to one trash entry. Names may contain ':'."""
    return trash_key(trash_name, '')


def _where_prefix(prefix):
    return 'substr(filename, 1, ?) = ?', (len(prefix), prefix)


def move_exclusive(src: Path, dst: Path):
    """Move src to dst without overwriting an existing destination. Raises FileExistsError."""
    try:
        os.link(src, dst)
    except OSError as e:
        if e.errno in (errno.EXDEV, errno.EPERM, errno.ENOTSUP, errno.EACCES):
            if dst.exists():
                raise FileExistsError(dst) from e
            src.rename(dst)
            return
        raise
    try:
        src.unlink()
    except OSError:
        dst.unlink(missing_ok=True)
        raise


def _fit_trash_name(stamp, basename):
    """Build '<stamp>_<basename>' within POSIX NAME_MAX while keeping the file extension."""
    prefix = f'{stamp}_'
    candidate = f'{prefix}{basename}'
    if len(candidate.encode()) <= MAX_TRASH_NAME_BYTES:
        return candidate
    suffix = Path(basename).suffix
    stem = basename.removesuffix(suffix)
    budget = MAX_TRASH_NAME_BYTES - len(prefix.encode()) - len(suffix.encode())
    encoded_stem = stem.encode()[:max(budget, 1)].decode(errors='ignore') or 'file'
    return f'{prefix}{encoded_stem}{suffix}'


def move_file_to_trash(filename):
    """Move an active file into TRASH_FOLDER without touching the DB.

    Returns (normalized filename, original Path, trash_name, trash_path).
    """
    filename, source_path = normalize_active_filename(filename, require_exists=True)
    stamp = time.time_ns()
    while True:
        trash_name = _fit_trash_name(stamp, source_path.name)
        trash_path = TRASH_FOLDER / trash_name
        try:
            move_exclusive(source_path, trash_path)
            return filename, source_path, trash_name, trash_path
        except FileExistsError:
            stamp += 1


def record_trashed(conn, filename, trash_name):
    """Re-key a trashed file's DB rows and drop its group memberships."""
    key = trash_key(trash_name, filename)
    rename_filename(conn, filename, key)
    remove_from_groups(conn, [filename])
    return key


def move_to_trash(conn, filename):
    """Move a media file to the trash and re-key its rows. Raises on invalid or missing files."""
    filename, _source, trash_name, _dest = move_file_to_trash(filename)
    key = record_trashed(conn, filename, trash_name)
    delete_thumbnail(filename)
    return key


def find_trash_record(conn, trash_name):
    """Return (exact row key or prefix, original relative path)."""
    prefix = key_prefix(trash_name)
    where, params = _where_prefix(prefix)
    for table in FILENAME_TABLES:
        row = conn.execute(f'SELECT filename FROM {table} WHERE {where} LIMIT 1', params).fetchone()
        if row:
            return row['filename'], row['filename'][len(prefix):]
    # No rows (e.g. a file dropped into .trash by hand): restore to the top level.
    return None, parse_trash_name(trash_name)[0]


def restore_records(conn, key, original_filename):
    """Re-key a trash entry's rows back to its original path."""
    clear_filename(conn, original_filename)
    if not key:
        return
    for table in FILENAME_TABLES:
        conn.execute(f'UPDATE {table} SET filename = ? WHERE filename = ?', (original_filename, key))


def delete_trash_records(conn, prefix=TRASH_PREFIX):
    """Delete the rows of one trash entry, or of every entry with the default prefix."""
    where, params = _where_prefix(prefix)
    for table in FILENAME_TABLES:
        conn.execute(f'DELETE FROM {table} WHERE {where}', params)


def parse_trash_name(trash_name):
    """Split '<time_ns>_<name>' into (name, trashed-at seconds); other names are returned as-is."""
    stamp, sep, name = trash_name.partition('_')
    if sep and stamp.isdigit():
        try:
            return name, int(stamp) / 1e9
        except (ValueError, OverflowError):
            return name, None
    return trash_name, None
