"""Saving the image or video at a link into the library, with yt-dlp, in a background thread.

A download's progress lives in the downloads table rather than in memory, because the
gunicorn worker that started it is rarely the one that answers the next poll.
"""
import ipaddress
import logging
import os
import re
import shutil
import socket
import threading
import time
import uuid
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

import yt_dlp
from flask import Blueprint, abort
from werkzeug.utils import secure_filename

from ..catalog import invalidate_images_cache
from ..config import DOWNLOAD_FOLDER
from ..db import get_db
from ..media import allowed_file
from .common import json_body
from .images import add_to_library
from .tags import request_tags

logger = logging.getLogger(__name__)

bp = Blueprint('downloads', __name__)

ACTIVE = ('starting', 'downloading', 'processing')
ACTIVE_SQL = ', '.join('?' * len(ACTIVE))
MAX_ACTIVE_DOWNLOADS = 4
SOCKET_TIMEOUT = 30
# A download that hasn't written progress for this long died with its worker
STALE_SECONDS = 300
# Finished downloads stay listed this long, so every open page sees how they ended
SHOW_FINISHED_SECONDS = 60
# The image types Imgy shows, by the Content-Type a server sends them with
IMAGE_TYPES = {'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp'}
# Asked for by name, so a server that picks a format by what the browser takes doesn't send AVIF
ACCEPT = 'image/webp,image/png,image/jpeg,image/gif,text/html;q=0.9,*/*;q=0.8'
# yt-dlp's ways of saying a page it understands holds no video: such a page may still have an image
NO_VIDEO = re.compile(r'No (video|media)|not a video|Unsupported URL')


def _check_public_url(url):
    """Validate that url is http/https and resolves only to public (global, non-multicast) IPs.

    Returns the hostname, or raises ValueError with a user-facing reason.
    """
    try:
        parsed = urlsplit(url)
        port = parsed.port
    except ValueError:
        raise ValueError('Paste a valid link that starts with http:// or https://')
    if parsed.scheme not in ('http', 'https') or not parsed.hostname:
        raise ValueError('Paste a link that starts with http:// or https://')
    try:
        infos = socket.getaddrinfo(parsed.hostname, port or (443 if parsed.scheme == 'https' else 80), type=socket.SOCK_STREAM)
    except socket.gaierror:
        raise ValueError('Could not resolve that host')
    if not infos:
        raise ValueError('Could not resolve that host')
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        ip = getattr(ip, 'ipv4_mapped', None) or ip
        if not ip.is_global or ip.is_multicast:
            raise ValueError('Links to local or private addresses are not allowed')
    return parsed.hostname


class _PublicRedirectHandler(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        try:
            _check_public_url(newurl)
        except ValueError as e:
            raise URLError(str(e))
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_IMAGE_OPENER = build_opener(_PublicRedirectHandler())


@bp.post('/downloads')
def start_download():
    data = json_body()
    url = data.get('url')
    url = url.strip() if isinstance(url, str) else ''
    try:
        host = _check_public_url(url)
    except ValueError as e:
        abort(400, str(e))
    tags = request_tags(data.get('tags', []))
    download_id = uuid.uuid4().hex[:12]
    with get_db() as conn:
        active = conn.execute(f'SELECT COUNT(*) FROM downloads WHERE status IN ({ACTIVE_SQL})', ACTIVE).fetchone()[0]
        if active >= MAX_ACTIVE_DOWNLOADS:
            abort(429, f'Too many downloads running at once (max {MAX_ACTIVE_DOWNLOADS})')
        conn.execute('DELETE FROM downloads WHERE updated_at < ?', (time.time() - 86400,))
        conn.execute('INSERT INTO downloads (id, url, site, status, updated_at) VALUES (?, ?, ?, ?, ?)',
                     (download_id, url, host.removeprefix('www.'), 'starting', time.time()))
        conn.commit()
    threading.Thread(target=_download, args=(download_id, url, tags), daemon=True).start()
    return {'id': download_id}, 202


@bp.get('/downloads')
def list_downloads():
    now = time.time()
    with get_db() as conn:
        conn.execute(f'''UPDATE downloads SET status = 'failed', error = 'The download stopped answering', updated_at = ?
                         WHERE status IN ({ACTIVE_SQL}) AND updated_at < ?''', (now, *ACTIVE, now - STALE_SECONDS))
        conn.commit()
        rows = conn.execute(f'''SELECT id, site, status, title, part, downloaded, total, filename, error FROM downloads
                                WHERE status IN ({ACTIVE_SQL}) OR updated_at > ? ORDER BY rowid''',
                            (*ACTIVE, now - SHOW_FINISHED_SECONDS)).fetchall()
    return {'downloads': [dict(row) for row in rows]}


@bp.delete('/downloads/<download_id>')
def cancel_download(download_id):
    with get_db() as conn:
        conn.execute(f"UPDATE downloads SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ({ACTIVE_SQL})",
                     (time.time(), download_id, *ACTIVE))
        conn.commit()
    return {'success': True}


def _download(download_id, url, tags):
    workdir = DOWNLOAD_FOLDER / download_id
    last_write = 0.0

    def update(**fields):
        """Record progress, or stop the download if it was cancelled or timed out."""
        with get_db() as conn:
            row = conn.execute('SELECT status FROM downloads WHERE id = ?', (download_id,)).fetchone()
            if not row or row['status'] not in ACTIVE:
                raise yt_dlp.utils.DownloadCancelled()
            fields['updated_at'] = time.time()
            assignments = ', '.join(f'{name} = ?' for name in fields)
            conn.execute(f'UPDATE downloads SET {assignments} WHERE id = ?', (*fields.values(), download_id))
            conn.commit()

    def on_progress(progress):
        nonlocal last_write
        if progress['status'] != 'downloading' or time.monotonic() - last_write < 0.5:
            return
        last_write = time.monotonic()
        info = progress['info_dict']
        # Sites like YouTube serve the picture and the sound as two files that ffmpeg joins after
        part = 'video' if info.get('acodec') == 'none' else 'audio' if info.get('vcodec') == 'none' else None
        update(status='downloading', title=info.get('title'), part=part, downloaded=progress.get('downloaded_bytes'),
               total=progress.get('total_bytes') or progress.get('total_bytes_estimate'))

    def on_postprocess(progress):
        if progress['status'] == 'started':
            update(status='processing')

    options = {
        'paths': {'home': str(workdir), 'temp': str(workdir)},
        'outtmpl': '%(title).100B.%(ext)s',
        'noplaylist': True,
        'playlist_items': '1',  # a playlist or a post with several videos gives its first one
        # The best quality the site has (yt-dlp's default choice), joined into MP4 so the file keeps
        # a type Imgy lists. No size cap, as for uploads.
        'merge_output_format': 'mp4',
        'match_filter': yt_dlp.utils.match_filter_func('!is_live'),
        'updatetime': False,  # the file's date is when it was added, as for an upload
        'socket_timeout': SOCKET_TIMEOUT,
        'progress_hooks': [on_progress],
        'postprocessor_hooks': [on_postprocess],
        'quiet': True,
        'noprogress': True,
    }
    try:
        workdir.mkdir(parents=True, exist_ok=True)
        with yt_dlp.YoutubeDL(options) as ydl:
            path = _download_image(url, workdir, update, direct_only=True)
            if not path:
                try:
                    path = _download_video(ydl, url)
                except yt_dlp.utils.DownloadError as e:
                    # A post or page with a picture and no video: take its preview image (og:image)
                    if not NO_VIDEO.search(str(e)):
                        raise
                    try:
                        path = _download_image(url, workdir, update)
                    except (HTTPError, URLError, ValueError):
                        path = None
                    if not path:
                        raise
        update(status='processing')  # last chance to cancel before the file joins the library
        added = add_to_library(path.name, lambda dest: os.replace(path, dest), tags)
        invalidate_images_cache()
        update(status='done', filename=added['filename'])
    except yt_dlp.utils.DownloadCancelled:
        pass
    except yt_dlp.utils.YoutubeDLError as e:
        # "ERROR: [youtube] dQw4w9WgXcQ: Private video (caused by ...)" -> "Private video"
        _fail(download_id, re.sub(r'^(ERROR: )?(\[[^\]]+\] ([^:\s]+: )?)?|\s*\(caused by .*$', '', str(e)))
    except Exception:
        logger.exception(f'Download of {url} failed')
        _fail(download_id, 'Internal error')
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def _download_video(ydl, url):
    info = ydl.extract_info(url)
    entry = (info.get('entries') or [info])[0] if info else None
    path = Path(entry['requested_downloads'][0]['filepath']) if entry and entry.get('requested_downloads') else None
    if not path or not path.exists():
        raise yt_dlp.utils.DownloadError('Nothing to download. Live streams are skipped.')
    if path.suffix == '.unknown_video':  # yt-dlp's name for a direct link that isn't a video
        raise yt_dlp.utils.DownloadError('No video at that link')
    if not allowed_file(path.name):
        raise yt_dlp.utils.DownloadError(f'The site sent a {path.suffix} file, which Imgy can\'t show')
    return path


def _download_image(url, workdir, update, direct_only=False):
    """Save the image at url, or, unless direct_only, the image a web page names as its preview.

    Returns None when there is no image there. Only the headers are read of anything else, so a
    direct link to a video isn't fetched twice."""
    _check_public_url(url)
    req = Request(url, headers={'Accept': ACCEPT, 'User-Agent': 'Imgy'})
    try:
        response = _IMAGE_OPENER.open(req, timeout=SOCKET_TIMEOUT)
    except (HTTPError, URLError):
        if direct_only:
            return None  # some sites refuse plain requests but still work through yt-dlp
        raise
    with response:
        content_type = response.headers.get('Content-Type', '').split(';')[0].strip().lower()
        if content_type == 'text/html' and not direct_only:
            page_image = _page_image(response.read(2 * 1024 * 1024).decode(errors='replace'), response.url)
            if page_image:
                try:
                    _check_public_url(page_image)
                except ValueError:
                    return None
                return _download_image(page_image, workdir, update, direct_only=True)
            return None
        if not content_type.startswith('image/'):
            return None
        if content_type not in IMAGE_TYPES:
            raise yt_dlp.utils.DownloadError(f'The site sent the image as {content_type.removeprefix("image/").upper()}, which Imgy can\'t show')
        stem = secure_filename(Path(urlsplit(response.url).path).stem)[:100] or 'image'
        path = workdir / f'{stem}{IMAGE_TYPES[content_type]}'
        try:
            total = int(response.headers.get('Content-Length') or 0) or None
        except ValueError:
            total = None
        update(status='downloading', title=path.name, part=None, downloaded=0, total=total)
        size = 0
        last_update = time.monotonic()
        with open(path, 'wb') as f:
            while chunk := response.read(1024 * 1024):
                size += len(chunk)
                f.write(chunk)
                now = time.monotonic()
                if now - last_update >= 0.5:
                    last_update = now
                    update(downloaded=size)
    return path


def _page_image(html, page_url):
    """The preview image a page names for link previews (og:image, else twitter:image), or None."""
    images = {}
    for tag in re.findall(r'<meta\b[^>]*>', html):
        attrs = yt_dlp.utils.extract_attributes(tag)
        name = attrs.get('property') or attrs.get('name')
        if name in ('og:image', 'twitter:image') and attrs.get('content'):
            images.setdefault(name, urljoin(page_url, attrs['content']))
    return images.get('og:image') or images.get('twitter:image')


def _fail(download_id, message):
    with get_db() as conn:
        conn.execute("UPDATE downloads SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status != 'cancelled'",
                     (message, time.time(), download_id))
        conn.commit()
