"""The media listing: every file under UPLOAD_FOLDER merged with its DB metadata.

Walking the filesystem is the expensive part, so the serialized listing is cached for a
couple of seconds. Every handler that changes files, tags, favorites, metadata, or groups
must call invalidate_images_cache(). The cache is per process; a generation file under
DATA_DIR tells other gunicorn workers that their copy is stale.
"""
import gzip
import hashlib
import json
import logging
import os
import tempfile
import threading
import time
from urllib.parse import quote

from .config import DATA_DIR, TRASH_FOLDER
from .db import NOT_TRASHED, STANDALONE_TAG_FILENAME, get_db
from .media import is_video, read_dimensions, walk_active_files

logger = logging.getLogger(__name__)

CACHE_TTL = 2.0
_GENERATION_FILE = DATA_DIR / '.images-cache-generation'
_cache = (None, 0.0, None)  # (data, timestamp, generation), replaced as a tuple to avoid torn reads
_lock = threading.Lock()
_packed = (None, b'', '')  # (listing, its gzip, its ETag), so each rebuild is compressed and hashed once


def invalidate_images_cache():
    global _cache
    _cache = (None, 0.0, None)
    tmp_name = None
    try:
        fd, tmp_name = tempfile.mkstemp(dir=DATA_DIR, prefix='.gen-')
        try:
            os.write(fd, str(time.time_ns()).encode())
        finally:
            os.close(fd)
        os.replace(tmp_name, _GENERATION_FILE)
        tmp_name = None
    except OSError as e:
        logger.warning(f'Could not update {_GENERATION_FILE}: {e}')
        if tmp_name:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass


def _generation():
    try:
        return _GENERATION_FILE.read_text()
    except OSError:
        return None


def _cached(generation):
    """The cached listing if it is still fresh, else None. Read once: another thread may replace it."""
    data, ts, gen = _cache
    if data is not None and gen == generation and time.monotonic() - ts < CACHE_TTL:
        return data
    return None


def images_json():
    """The listing as a JSON string: {"images": [...newest first], "groups": {id: [files]}, "trash_count": n}.

    Each image carries its "position" in the custom order, or null until it has been placed.
    """
    global _cache
    generation = _generation()
    data = _cached(generation)
    if data is not None:
        return data
    with _lock:
        generation = _generation()
        data = _cached(generation)
        if data is None:
            data = _build_listing()
            _cache = (data, time.monotonic(), generation)
        return data


def images_packed():
    """(images_json(), the same gzipped, an ETag for it): 3.8 MB of JSON for 10,000 files gzips to 0.34 MB.

    The ETag lets the browser revalidate instead of downloading an unchanged listing again, and
    lets the client skip redrawing one it already has.
    """
    global _packed
    listing = images_json()
    packed = _packed  # read once: another thread may replace it
    if packed[0] is listing:
        return packed
    with _lock:
        packed = _packed
        if packed[0] is not listing:
            raw = listing.encode()
            packed = (listing, gzip.compress(raw, 6), hashlib.md5(raw, usedforsecurity=False).hexdigest())
            if _cache[0] is listing:
                _packed = packed
        return packed


def media_urls(rel_path, st):
    """Percent-encoded URLs for a media file, so names with '#', '?' or '%' still load.

    The modification time and size in the query name this version of the file, so browsers keep
    it for good (views.py) and fetch it again once it is replaced.
    """
    path = f'{quote(rel_path)}?v={int(st.st_mtime * 1000)}-{st.st_size}'
    return {'url': f'/images/{path}', 'thumbnail_url': f'/thumbnails/{path}'}


def _build_listing():
    # Read -> walk -> write, so no connection is held during the slow filesystem walk.
    with get_db() as conn:
        tags = _load_tags(conn)
        favorites = {row['filename'] for row in conn.execute(f'SELECT filename FROM favorites WHERE {NOT_TRASHED}')}
        metadata = {row['filename']: row for row in conn.execute(
            f'SELECT filename, created_at, width, height, position FROM image_metadata WHERE {NOT_TRASHED}')}
        groups, filename_to_group = _load_groups(conn)

    images = []
    new_metadata = []
    updated_metadata = []
    now = time.time()
    for path, rel_path, st in walk_active_files():
        meta = metadata.get(rel_path)
        # A size that can't be read is stored as 0 so the file isn't probed again on every rebuild.
        # A file written in the last minute may still be on its way in (a copy, a sync), so its
        # size stays empty and the next rebuild reads it again.
        unreadable = 0 if now - st.st_mtime > 60 else None
        if meta is None:
            w, h = read_dimensions(path, rel_path)
            created_at = st.st_mtime
            new_metadata.append((rel_path, created_at, w or unreadable, h or unreadable))
        elif meta['width'] is None:
            w, h = read_dimensions(path, rel_path)
            updated_metadata.append((w or unreadable, h or unreadable, rel_path))
            created_at = meta['created_at']
        else:
            created_at, w, h = meta['created_at'], meta['width'], meta['height']

        images.append({
            'filename': rel_path,
            **media_urls(rel_path, st),
            'tags': tags.get(rel_path, []),
            'is_favorite': rel_path in favorites,
            'modified': created_at,
            'position': meta['position'] if meta else None,
            'width': w or None,
            'height': h or None,
            'size': st.st_size,
            'type': 'video' if is_video(rel_path) else 'image',
            'group_id': filename_to_group.get(rel_path),
        })

    if new_metadata or updated_metadata:
        with get_db() as conn:
            conn.executemany('INSERT OR IGNORE INTO image_metadata (filename, created_at, width, height) VALUES (?, ?, ?, ?)', new_metadata)
            conn.executemany('UPDATE image_metadata SET width = ?, height = ? WHERE filename = ?', updated_metadata)
            conn.commit()

    images.sort(key=lambda img: img['modified'], reverse=True)
    return json.dumps({'images': images, 'groups': groups, 'trash_count': _count_trash()}, separators=(',', ':'))


def _count_trash():
    try:
        with os.scandir(TRASH_FOLDER) as entries:
            return sum(1 for e in entries if not e.name.startswith('.') and e.is_file())
    except OSError:
        return 0


def _load_tags(conn):
    rows = conn.execute(
        f'SELECT filename, tag FROM tags WHERE {NOT_TRASHED} AND filename != ?',
        (STANDALONE_TAG_FILENAME,),
    )
    tags = {}
    for row in rows:
        tags.setdefault(row['filename'], []).append(row['tag'])
    return tags


def _load_groups(conn):
    """Return ({group_id: [filename, ...]}, {filename: group_id})."""
    groups = {}
    filename_to_group = {}
    for row in conn.execute('SELECT group_id, filename FROM image_groups'):
        groups.setdefault(row['group_id'], []).append(row['filename'])
        filename_to_group[row['filename']] = row['group_id']
    return groups, filename_to_group
