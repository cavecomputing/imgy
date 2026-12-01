"""Tags on files, and the global tag list."""
import sqlite3

from flask import Blueprint, abort, jsonify, request

from ..catalog import invalidate_images_cache
from ..config import MAX_BULK_FILES, MAX_BULK_TAGS
from ..db import NOT_TRASHED, STANDALONE_TAG_FILENAME, active_tag_names, get_db
from .common import active_files, json_body
from .settings import rename_tag_in_groups

bp = Blueprint('tags', __name__)

TOO_MANY = f'Too many items (max {MAX_BULK_FILES} files, {MAX_BULK_TAGS} tags)'


def validate_tag(tag):
    """A tag is 1-100 characters with no control characters."""
    return bool(tag) and len(tag) <= 100 and not any(ord(c) < 32 or ord(c) == 127 for c in tag)


def request_tags(tags):
    """Validate a list of tag names from the request: lowercased, stripped, de-duplicated."""
    if not isinstance(tags, list):
        abort(400, 'Tags must be a list')
    if len(tags) > MAX_BULK_TAGS:
        abort(400, TOO_MANY)
    normalized = []
    for tag in tags:
        tag = tag.strip().lower() if isinstance(tag, str) else None
        if not validate_tag(tag):
            abort(400, 'Invalid tag name')
        normalized.append(tag)
    return list(dict.fromkeys(normalized))


@bp.get('/tags')
def list_tags():
    with get_db() as conn:
        response = jsonify(active_tag_names(conn))
    response.add_etag()  # loadData() compares it with the listing's to skip an unchanged reload
    response.cache_control.no_cache = True
    return response.make_conditional(request)


@bp.post('/tags/create')
def create_tag():
    """Create a tag that is not attached to any image yet."""
    tag, = request_tags([json_body().get('tag')])
    with get_db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        if conn.execute(f'SELECT 1 FROM tags WHERE tag = ? AND {NOT_TRASHED} LIMIT 1', (tag,)).fetchone():
            abort(409, 'Tag already exists')
        try:
            conn.execute('INSERT INTO tags (filename, tag) VALUES (?, ?)', (STANDALONE_TAG_FILENAME, tag))
            conn.commit()
        except sqlite3.IntegrityError:
            abort(409, 'Tag already exists')
    invalidate_images_cache()
    return {'success': True, 'tag': tag}


@bp.delete('/tags/remove-all')
def delete_tag():
    """Delete a tag (?tag=...) from every image and the standalone tag list.

    Trashed files keep it, so a restore brings them back as they were. The tag is a query
    parameter because tags may contain '/'.
    """
    tag = request.args.get('tag', '').strip().lower()
    if not tag:
        abort(400, 'Tag required')
    with get_db() as conn:
        conn.execute(f'DELETE FROM tags WHERE tag = ? AND {NOT_TRASHED}', (tag,))
        rename_tag_in_groups(conn, tag, None)
        conn.commit()
    invalidate_images_cache()
    return {'success': True}


@bp.post('/tags/rename')
def rename_tag():
    """Rename a tag everywhere, merging into the new name where an image already has it."""
    data = json_body()
    old_tag, = request_tags([data.get('old_tag')])
    new_tag, = request_tags([data.get('new_tag')])
    if old_tag == new_tag:
        abort(400, 'Invalid tag names')
    with get_db() as conn:
        conn.execute('DELETE FROM tags WHERE tag = ? AND filename IN (SELECT filename FROM tags WHERE tag = ?)',
                     (old_tag, new_tag))
        conn.execute('UPDATE tags SET tag = ? WHERE tag = ?', (new_tag, old_tag))
        rename_tag_in_groups(conn, old_tag, new_tag)
        conn.commit()
    invalidate_images_cache()
    return {'success': True}


@bp.post('/tags/bulk')
def add_tags_bulk():
    data = json_body()
    filenames = active_files(data.get('filenames', []), MAX_BULK_FILES, TOO_MANY)
    tags = request_tags(data.get('tags', []))
    if filenames and tags:
        with get_db() as conn:
            conn.executemany('INSERT OR IGNORE INTO tags (filename, tag) VALUES (?, ?)',
                             [(f, t) for f in filenames for t in tags])
            conn.commit()
        invalidate_images_cache()
    return {'success': True}


@bp.post('/tags/bulk-remove')
def remove_tags_bulk():
    data = json_body()
    filenames = active_files(data.get('filenames', []), MAX_BULK_FILES, TOO_MANY, must_exist=False)
    tags = request_tags(data.get('tags', []))
    if filenames and tags:
        with get_db() as conn:
            conn.executemany('DELETE FROM tags WHERE filename = ? AND tag = ?',
                             [(f, t) for f in filenames for t in tags])
            conn.commit()
        invalidate_images_cache()
    return {'success': True}
