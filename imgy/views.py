"""The single-page app shell plus the routes that serve media files and thumbnails."""
import json
from pathlib import Path

from flask import Blueprint, current_app, jsonify, render_template, request, send_from_directory

from .config import PASSWORD, THUMBNAIL_FOLDER, UPLOAD_FOLDER
from .media import normalize_active_filename
from .thumbnails import get_or_create_preview, get_or_create_thumbnail

bp = Blueprint('views', __name__)


@bp.get('/')
def index():
    return render_template('index.html', has_password=bool(PASSWORD), assets=_asset_urls())


def _asset_urls():
    """'/static/<file>' -> that URL with ?v=<mtime> for the app's CSS and JS modules.

    Browsers then keep each file for good (_versioned_static) instead of asking for every one of
    them again on each visit, and fetch a file again once it changes. Read on each page load, so
    an edit shows up on the next reload. The page's import map applies it to the modules' imports.
    """
    static = Path(current_app.static_folder)
    urls = {}
    for path in [*static.glob('*.css'), *static.glob('js/*.js')]:
        url = f'/static/{path.relative_to(static).as_posix()}'
        urls[url] = f'{url}?v={path.stat().st_mtime_ns}'
    return urls


@bp.get('/sw.js')
def service_worker():
    # A worker only controls pages under its own path, so it can't be served from /static/.
    return send_from_directory(current_app.static_folder, 'sw.js')


@bp.get('/manifest.webmanifest')
def manifest():
    app_manifest = json.loads((Path(current_app.root_path) / 'manifest.json').read_text())
    # Phones go fullscreen. A desktop app with its title bar hidden gets Chrome's address flashed
    # over it at every launch, so desktop keeps the standalone window.
    if request.headers.get('Sec-CH-UA-Mobile') == '?1':
        app_manifest['display_override'] = ['fullscreen']
    response = jsonify(app_manifest)
    response.mimetype = 'application/manifest+json'
    response.vary.add('Sec-CH-UA-Mobile')
    return response


@bp.get('/images/<path:filename>')
def serve_image(filename):
    try:
        filename, _path = normalize_active_filename(filename, require_exists=True)
    except (ValueError, FileNotFoundError):
        return jsonify({'error': 'File not found'}), 404
    return versioned(send_from_directory(UPLOAD_FOLDER, filename))


def versioned(response):
    """Let browsers keep a response for good when its URL names a version (media_urls() adds ?v=).

    Private, so a caching proxy or CDN in front never keeps a copy for others (IMGY_PASSWORD).
    """
    if request.args.get('v'):
        response.cache_control.no_cache = None
        response.cache_control.private = True
        response.cache_control.max_age = 31536000
        response.cache_control.immutable = True
    return response


@bp.after_app_request
def _response_headers(response):
    """Cache versioned static assets for good, keep media safe from MIME sniffing, and mark
    authenticated responses private so reverse proxies never cache them across users."""
    if request.endpoint == 'static' and response.status_code in (200, 304):
        versioned(response)
    if request.endpoint in ('views.serve_image', 'views.serve_thumbnail', 'views.serve_preview'):
        response.headers.setdefault('X-Content-Type-Options', 'nosniff')
    if PASSWORD and request.endpoint not in ('auth.login', 'static', 'views.manifest', 'views.service_worker'):
        if not response.cache_control.immutable:
            response.cache_control.private = True
        response.vary.add('X-Imgy-Password')
    return response


@bp.get('/thumbnails/<path:filename>')
def serve_thumbnail(filename):
    t_rel = get_or_create_thumbnail(filename)
    if not t_rel:
        return jsonify({'error': 'Thumbnail not available'}), 404
    return versioned(send_from_directory(THUMBNAIL_FOLDER, t_rel, mimetype='image/jpeg'))


@bp.get('/previews/<path:filename>')
def serve_preview(filename):
    result = get_or_create_preview(filename)
    if not result:
        return jsonify({'error': 'File not found'}), 404
    kind, rel = result
    if kind == 'preview':
        return versioned(send_from_directory(THUMBNAIL_FOLDER, rel, mimetype='image/webp'))
    return versioned(send_from_directory(UPLOAD_FOLDER, rel))
