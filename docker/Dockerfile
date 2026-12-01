# The build context is the repo root, not this folder, so COPY paths start there.
# compose.yml sets that up; to build by hand: docker build -f docker/Dockerfile .
FROM python:3.14-slim

# gosu for dropping privileges, ffmpeg for video thumbnails
RUN apt-get update && apt-get install -y --no-install-recommends \
    gosu \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

# Deno, the JavaScript runtime yt-dlp needs to download from YouTube (other sites work without it)
COPY --from=denoland/deno:bin-2.9.8 /deno /usr/local/bin/deno

WORKDIR /app

# Install Python deps from uv.lock first (cache-friendly layer). uv is mounted for this
# step only, so it isn't left in the image.
COPY pyproject.toml uv.lock ./
RUN --mount=from=ghcr.io/astral-sh/uv:0.12.24,source=/uv,target=/bin/uv \
    uv sync --locked --no-dev --no-cache --compile-bytecode --no-python-downloads
ENV PATH="/app/.venv/bin:$PATH"

COPY app.py .
COPY imgy/ imgy/
COPY --chmod=755 docker/entrypoint.sh .

RUN mkdir -p /data

EXPOSE 5000

ENV DATA_DIR=/data
ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/', timeout=4)" || exit 1

ENTRYPOINT ["/app/entrypoint.sh"]
# --preload sets up the database once, before the workers fork. Four workers switching a new
# database to WAL at the same moment can fail with "database is locked".
CMD ["gunicorn", "--bind", "0.0.0.0:5000", "--workers", "4", "--worker-class", "gthread", "--threads", "8", "--timeout", "120", "--preload", "app:app"]
