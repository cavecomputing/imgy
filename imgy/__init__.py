"""Imgy: a local-first image and video organizer."""
import logging
import mimetypes
from urllib.parse import urlsplit

from flask import Flask, abort, request
from werkzeug.middleware.proxy_fix import ProxyFix

from . import api, auth, views
from .config import ALLOWED_HOSTS, PASSWORD, THUMBNAIL_FOLDER, TRASH_FOLDER, UPLOAD_FOLDER
from .db import init_db


def create_app():
    logging.basicConfig(level=logging.INFO)
    # Browsers refuse module scripts not served as JavaScript, and some Windows registries
    # map .js to text/plain; minimal containers can also lack newer media types.
    mimetypes.add_type('text/javascript', '.js')
    mimetypes.add_type('image/webp', '.webp')
    mimetypes.add_type('video/x-matroska', '.mkv')
    mimetypes.add_type('video/mp4', '.m4v')
    # Firefox installs a downloaded extension only when it is served as this type.
    mimetypes.add_type('application/x-xpinstall', '.xpi')
    app = Flask(__name__)
    # With ALLOWED_HOSTS set, answer 400 to other Host headers, so a web page can't point its own
    # hostname at this machine (DNS rebinding) and read the library and the API key as same-origin.
    if '*' not in ALLOWED_HOSTS:
        app.config['TRUSTED_HOSTS'] = ['localhost', '127.0.0.1', '[::1]', *ALLOWED_HOSTS]

    for folder in (UPLOAD_FOLDER, TRASH_FOLDER, THUMBNAIL_FOLDER):
        folder.mkdir(parents=True, exist_ok=True)
    init_db()

    if PASSWORD:
        # A reverse proxy tells us the browser used HTTPS; that decides whether the cookie is Secure.
        app.wsgi_app = ProxyFix(app.wsgi_app, x_for=0, x_proto=1)
        app.session_interface = auth.SessionInterface()
        app.config.update(
            # Cookies ignore the port, so a plain "session" would collide with other apps on the same host.
            SESSION_COOKIE_NAME='imgy_session',
            SESSION_COOKIE_SAMESITE='Lax',
            PERMANENT_SESSION_LIFETIME=auth.REMEMBER_FOR,
        )
        app.secret_key = auth.signing_key()
        app.register_blueprint(auth.bp)

    app.register_blueprint(views.bp)
    app.register_blueprint(api.bp)

    @app.before_request
    def reject_cross_site_requests():
        """Refuse changes sent by another site's page in the same browser (with no password, the only guard).

        Browsers send Sec-Fetch-Site to localhost and HTTPS servers. Over plain HTTP elsewhere they
        send only Origin, which must then match the host and port exactly (another port on the
        same machine is another site). Scripts like curl send neither.

        Firefox extension pages (the Imgy extension's upload window) send a moz-extension:// Origin,
        which no web page can forge, so those writes pass whatever Sec-Fetch-Site says.
        """
        if request.method in ('GET', 'HEAD', 'OPTIONS'):
            return
        site = request.headers.get('Sec-Fetch-Site')
        origin = request.headers.get('Origin')
        if origin and origin.startswith('moz-extension://'):
            return
        if (site is not None and site not in ('same-origin', 'none')) \
                or (site != 'same-origin' and origin is not None
                    and urlsplit(origin).netloc.lower() != request.host.lower()):
            abort(403, 'Cross-site request blocked')

    # After the cross-site guard, so another site can't post a sign-in either.
    if PASSWORD:
        app.before_request(auth.require_login)

    return app
