#!/bin/sh
set -eu

DATA_DIR="${DATA_DIR:-/data}"
mkdir -p "${DATA_DIR}/images/.thumbnails" "${DATA_DIR}/images/.trash"

# If running as root, fix DATA_DIR ownership (never following symlinks) and re-exec as the target user
if [ "$(id -u)" = "0" ]; then
    TARGET_UID="${PUID:-1000}"
    TARGET_GID="${PGID:-1000}"
    case "$TARGET_UID:$TARGET_GID" in
        *[!0-9:]*) echo "PUID and PGID must be numeric" >&2; exit 1 ;;
    esac
    find "$DATA_DIR" -not -type l \( \! -user "$TARGET_UID" -o \! -group "$TARGET_GID" \) -exec chown -h "${TARGET_UID}:${TARGET_GID}" {} +
    # Numeric UIDs not in /etc/passwd keep HOME=/root (unwritable), breaking deno and yt-dlp caches
    export HOME=/tmp XDG_CACHE_HOME=/tmp/.cache DENO_DIR=/tmp/.cache/deno
    exec gosu "${TARGET_UID}:${TARGET_GID}" "$@"
fi

exec "$@"
