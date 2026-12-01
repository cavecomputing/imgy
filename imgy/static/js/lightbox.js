/** Full-screen viewer with a details panel, zoom, pan, pinch, and swipe navigation. */
import { getCurrentLightboxImage, State } from './state.js';
import { Elements } from './dom.js';
import { encodePath, esc, formatCount, formatFileSize, formatShortDate, getDisplayFilename, getExtension, getImageBaseName, isVideo } from './utils.js';
import { setToggleButtonState, showToast } from './ui.js';
import { applyFilters } from './data.js';
import { startHeaderInlineRename } from './rename.js';
import { deleteImage, removeTags, replaceImage, toggleFavorite, updateLocalState } from './actions.js';
import { closeLightboxTagFlyup, openLightboxTagFlyup, toggleLightboxTagFlyup } from './flyup.js';
import { toggleTagFilter } from './filters.js';
import { clearCardFocus } from './navigation.js';
import { scrollToIndex } from './grid.js';

const FILE_TYPES = { jpg: 'JPEG', jpeg: 'JPEG', png: 'PNG', gif: 'GIF', webp: 'WebP', bmp: 'BMP' };
const STRIP_REACH = 4; // files the strip shows on each side of the open one
const PREVIEW_MAX_DIM = 2400;
const PREVIEW_MIN_BYTES = 1_500_000;
const GRACE_THUMB_MS = 40;   // brief wait for HTTP-cached / LAN decode before flashing the blurred thumbnail
const SETTLE_WORK_MS = 140;  // pause before prefetching neighbors, upgrading to raw original, and fetching EXIF
const RAPID_STEP_MS = 180;   // faster stepping skips cloning/fading the blurred ambient layer
const EXIF_CACHE_MAX = 200;
const IS_COARSE = matchMedia('(pointer: coarse)').matches;
const CACHE_MAX_ENTRIES = IS_COARSE ? 6 : 12;
const CACHE_MAX_BYTES = (IS_COARSE ? 64 : 180) * 1024 * 1024;

// Memory-bounded decoded LRU cache (url -> { img, decoded, failed, bytes, aborted, promise }).
// Keeps recently viewed and prefetched images decoded in RAM so stepping back/forth is instant,
// while aborting stale in-flight downloads so poor remote connections are never clogged.
const imageCache = new Map();
const exifCache = new Map();
let exifController = null;
let exifTimer = 0;
let settleTimer = 0;
let lastNavDir = 1;
let lastStepAt = 0;
let shownFilename = null;
let openedFilename = null;
let lightboxHistoryPushed = false;
let ignoringPop = 0;
let pannedWithMouse = false;
let shownVersion = 0; // bumped for each file shown and on closing, so a load that finishes late knows it is stale
let fadingAmbient = null; // a copy of the last file's glow, fading out over the new one
let flight = null; // the viewer opening out of a card or closing into one, while it does (flyViewer())

// A finger down on the image that may turn out to be a tap, and the last tap, so a double tap can
// zoom in or back out. The second tap must start within DOUBLE_TAP_MS of the first and DOUBLE_TAP_PX of it.
let tapStart = null;
let lastTap = null;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 40;
const TAP_ZOOM = 2.5; // how far a double tap or double click zooms a fitted image

// A one-finger drag on an unzoomed file: sideways the file follows the finger with its neighbour
// coming in beside it and its glow fading in over the room ('browse'), downwards it shrinks away as
// the viewer fades ('close'). `peeks` and `glows` are the neighbours and their glows drawn for it;
// `arriving` is the neighbour left standing in for the new file until the viewer puts that file up.
let drag = null;
let arriving = null;
const PEEK_GAP = 16; // between a file and its neighbour while they slide
const SETTLE_MS = 280; // a glide not set by the finger's speed

/** Whether to ask the server for a smaller copy of `img` first. image_preview() in thumbnails.py decides the same way what to send. */
function needsPreview(img) {
    if (!img || isVideo(img.filename)) return false;
    const ext = getExtension(img.filename).toLowerCase();
    if (ext === '.gif') return false;
    if ((img.width || 0) > PREVIEW_MAX_DIM || (img.height || 0) > PREVIEW_MAX_DIM) return true;
    // A WebP or PNG may be animated, and the server answers for one with the original: asked for
    // by its file size, it would be fetched twice, as the preview and again as the original
    return ext !== '.webp' && ext !== '.png' && (img.size || 0) > PREVIEW_MIN_BYTES;
}

function previewUrlFor(img) {
    return needsPreview(img) ? img.url.replace(/^\/images\//, '/previews/') : img.url;
}

function estimatedBytes(img, isPreview) {
    let w = img?.width || 1600, h = img?.height || 1200;
    if (isPreview && Math.max(w, h) > PREVIEW_MAX_DIM) {
        const scale = PREVIEW_MAX_DIM / Math.max(w, h);
        w = Math.round(w * scale);
        h = Math.round(h * scale);
    }
    return w * h * 4;
}

function touchCache(url, entry) {
    imageCache.delete(url);
    imageCache.set(url, entry);
}

function protectedCacheUrls() {
    const keep = new Set();
    const cur = getCurrentLightboxImage();
    if (Elements.lightbox.classList.contains('active') && cur && !isVideo(cur.filename)) {
        keep.add(cur.url);
        keep.add(previewUrlFor(cur));
    }
    return keep;
}

function evictImageCache(extraKeep = null) {
    const keep = protectedCacheUrls();
    if (extraKeep) for (const u of extraKeep) keep.add(u);
    let totalBytes = 0;
    for (const entry of imageCache.values()) totalBytes += entry.bytes;
    for (const [url, entry] of imageCache) {
        if (imageCache.size <= CACHE_MAX_ENTRIES && totalBytes <= CACHE_MAX_BYTES) break;
        if (keep.has(url)) continue;
        if (!entry.decoded) entry.img.removeAttribute('src');
        entry.aborted = true;
        imageCache.delete(url);
        totalBytes -= entry.bytes;
    }
}

/** Abort downloads still in flight (except `keepUrls`), while preserving already-decoded entries in LRU. */
function abortInFlight(keepUrls = new Set()) {
    for (const [url, entry] of [...imageCache]) {
        if (entry.decoded || keepUrls.has(url)) continue;
        entry.aborted = true;
        entry.img.removeAttribute('src');
        imageCache.delete(url);
    }
}

function loadCached(url, estBytes = 4 * 1024 * 1024) {
    const existing = imageCache.get(url);
    if (existing && !existing.failed && !existing.aborted) {
        touchCache(url, existing);
        return existing;
    }
    const el = new Image();
    el.decoding = 'async';
    el.src = url;
    const entry = { img: el, decoded: false, failed: false, bytes: estBytes, aborted: false, promise: null };
    entry.promise = el.decode().then(() => {
        if (entry.aborted) return false;
        entry.decoded = true;
        entry.bytes = (el.naturalWidth || 1) * (el.naturalHeight || 1) * 4;
        evictImageCache(new Set([url]));
        return !!el.naturalWidth;
    }, () => {
        if (!entry.aborted) {
            entry.failed = true;
            if (imageCache.get(url) === entry) imageCache.delete(url);
        }
        return false;
    });
    imageCache.set(url, entry);
    evictImageCache(new Set([url]));
    return entry;
}

/** Pre-warm an image's display tier ahead of opening or clicking it (gallery pointerdown / filmstrip hover). */
export function warmImage(img) {
    if (!img || isVideo(img.filename)) return;
    const url = previewUrlFor(img);
    if (imageCache.has(url) || imageCache.has(img.url)) return;
    let inFlight = 0;
    for (const entry of imageCache.values()) if (!entry.decoded) inFlight++;
    if (inFlight >= 2) return;
    loadCached(url, estimatedBytes(img, url !== img.url));
}

function cancelSettledWork() {
    clearTimeout(settleTimer);
    settleTimer = 0;
}

function neighbourFile(offset) {
    const files = State.filteredImages;
    if (files.length <= 1) return null;
    const img = files[(State.currentImageIndex + offset + files.length) % files.length];
    return img === getCurrentLightboxImage() || isVideo(img.filename) ? null : img;
}

/** Fetch and swap in the untouched raw original for the open image (preserving zoom and pan). */
function ensureFullResolution({ urgent = false } = {}) {
    const img = getCurrentLightboxImage();
    if (!img || isVideo(img.filename) || !Elements.lightbox.classList.contains('active')) return;
    const fullUrl = img.url;
    if (Elements.lightboxImage.getAttribute('src') === fullUrl) return;
    const version = shownVersion;
    if (urgent) {
        cancelSettledWork();
        abortInFlight(new Set([fullUrl, previewUrlFor(img)]));
    }
    const entry = loadCached(fullUrl, estimatedBytes(img, false));
    const apply = () => {
        if (version !== shownVersion || !Elements.lightbox.classList.contains('active')) return;
        if (!entry.decoded || !entry.img.naturalWidth) return;
        showImage(img, fullUrl);
        const pUrl = previewUrlFor(img);
        if (pUrl !== fullUrl) imageCache.delete(pUrl);
    };
    if (entry.decoded) apply();
    else entry.promise.then(ok => { if (ok) apply(); });
}

/**
 * Once navigation settles, warm the next display preview first (fast even over poor remote links),
 * then upgrade the current image to its lossless raw original, then warm -dir and +2*dir previews.
 */
function scheduleSettledWork(version) {
    cancelSettledWork();
    settleTimer = setTimeout(async () => {
        settleTimer = 0;
        if (version !== shownVersion || !Elements.lightbox.classList.contains('active')) return;
        const cur = getCurrentLightboxImage();
        if (!cur) return;

        // 1. Immediate next in travel direction (display preview for large files, original for small)
        const nextImg = neighbourFile(lastNavDir);
        if (nextImg) {
            const nextUrl = previewUrlFor(nextImg);
            if (!imageCache.has(nextUrl) && !imageCache.has(nextImg.url)) {
                await loadCached(nextUrl, estimatedBytes(nextImg, nextUrl !== nextImg.url)).promise;
            }
        }
        if (version !== shownVersion || !Elements.lightbox.classList.contains('active')) return;

        // 2. Upgrade current image from display preview to untouched raw original.
        // Skip upgrading a WebP/PNG whose preview already arrived at full dimensions (e.g. an
        // animated WebP/APNG > 2400 px where /previews/ returned the untouched original).
        const curExt = getExtension(cur.filename).toLowerCase();
        const previewIsOriginal = (curExt === '.webp' || curExt === '.png')
            && cur.width && cur.height
            && Elements.lightboxImage.naturalWidth === cur.width
            && Elements.lightboxImage.naturalHeight === cur.height;
        if (!isVideo(cur.filename) && Elements.lightboxImage.getAttribute('src') !== cur.url && !previewIsOriginal) {
            const fullEntry = loadCached(cur.url, estimatedBytes(cur, false));
            const ok = fullEntry.decoded ? true : await fullEntry.promise;
            if (version !== shownVersion || !Elements.lightbox.classList.contains('active')) return;
            if (ok && fullEntry.img.naturalWidth) {
                showImage(cur, cur.url);
                const pUrl = previewUrlFor(cur);
                if (pUrl !== cur.url) imageCache.delete(pUrl);
            }
        }
        if (version !== shownVersion || !Elements.lightbox.classList.contains('active')) return;

        // 3. Opposite neighbor and one extra step ahead in travel direction
        for (const offset of [-lastNavDir, lastNavDir * 2]) {
            if (version !== shownVersion || !Elements.lightbox.classList.contains('active')) return;
            const target = neighbourFile(offset);
            if (!target) continue;
            const url = previewUrlFor(target);
            if (imageCache.has(url) || imageCache.has(target.url)) continue;
            await loadCached(url, estimatedBytes(target, url !== target.url)).promise;
        }
    }, SETTLE_WORK_MS);
}

/**
 * Put `src` up for the file `img`, in the file's own size fitted to the viewer, so the thumbnail
 * standing in for the original fills the same box. It goes up blurred, and the blur fades out when
 * the original replaces it; anything else goes up as it is, unzoomed, with nothing fading or
 * zooming over from the last file.
 */
/** Give a picture or video the file's own shape and size, fitted to the viewer, before any of it has loaded. */
function fitToFile(el, img) {
    const sized = img.width && img.height;
    el.style.width = sized ? `min(${img.width}px, 100cqw, ${img.width / img.height} * 100cqh)` : '';
    el.style.aspectRatio = sized ? `${img.width} / ${img.height}` : '';
}

function showImage(img, src) {
    const el = Elements.lightboxImage;
    const isThumb = src === img.thumbnail_url && img.thumbnail_url !== img.url;
    const upgrading = shownFilename === img.filename && !isThumb;
    shownFilename = img.filename;
    fitToFile(el, img);
    el.style.display = '';
    el.alt = getImageBaseName(img.filename);
    el.classList.toggle('switching', isThumb);
    el.src = src;
    // After a swipe the neighbour that slid in stands in until the img can draw the new file: until
    // then the img would go on drawing the last one (Safari does, for as long as a big original
    // takes to decode, even one decoded ahead in another Image)
    if (arriving) {
        el.decode().catch(() => {}).then(() => {
            if (el.getAttribute('src') !== src) return; // a later call has it
            dropArriving();
            el.style.visibility = '';
        });
    }
    if (upgrading) return;
    resetZoom();
    el.style.transition = 'none';
    getComputedStyle(el).opacity; // applies the changes while transitions are off
    el.style.transition = '';
    if (drag?.mode === 'browse') drawDrag(drag.dx, drag.dy); // a swipe already on to the next file keeps it under the finger
}

/** The picture of file `idx`'s card in the gallery, if it is in the window: the viewer opens out of it and closes into it. */
function cardPicture(idx) {
    const picture = Elements.imageGrid.querySelector(`.image-card[data-idx="${idx}"] .card-media`);
    const box = picture?.getBoundingClientRect();
    return box && box.bottom > 0 && box.top < window.innerHeight ? picture : null;
}

/**
 * Grow the shown file out of `card` as the room fades in, or, closing, shrink it from the transform
 * `from` back into the card as the room fades from `dismiss` (where a swipe down left it) to nothing.
 * The file is cropped and rounded as the card shows it. With no card in the window, it fades in or out
 * where it is.
 */
function flyViewer(card, opening, from = 'none', dismiss = 0) {
    const media = shownMedia();
    const near = { transform: from, opacity: 1 };
    let far = { transform: from === 'none' ? 'scale(0.92)' : `${from} scale(0.92)`, opacity: 0 };
    const box = media.getBoundingClientRect(); // the zoom and any drag are reset, so this is the file's own box
    if (card && box.width && box.height) {
        const c = card.getBoundingClientRect();
        const scale = Math.max(c.width / box.width, c.height / box.height); // it covers the card, as the thumbnail does
        const cropX = (box.width - c.width / scale) / 2, cropY = (box.height - c.height / scale) / 2;
        far = { transform: `translate(${c.x + c.width / 2 - box.x - box.width / 2}px, ${c.y + c.height / 2 - box.y - box.height / 2}px) scale(${scale})`, opacity: 1 };
        if (cropX > 0.5 || cropY > 0.5) { // a group's square crop; a clip on any other card would cut off the file's shadow
            far.clipPath = `inset(${cropY}px ${cropX}px round ${parseFloat(getComputedStyle(card).borderTopLeftRadius) / scale}px)`;
            near.clipPath = `inset(0px 0px round ${getComputedStyle(media).borderTopLeftRadius})`;
        }
        card.style.visibility = 'hidden'; // the file is out of it
    }
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const options = { duration: reduce ? 0 : opening ? 280 : 240, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', fill: 'both' };
    // Set under the animation, it also turns off the glow's own fade, which would lag behind (CSS)
    Elements.lightbox.style.setProperty('--dismiss', opening ? 0 : 1);
    const animations = [
        media.animate(opening ? [far, near] : [near, far], options),
        Elements.lightbox.animate([{ '--dismiss': opening ? 1 : dismiss }, { '--dismiss': opening ? 0 : 1 }], options),
    ];
    flight = { animations, card };
    animations[0].finished.then(() => {
        if (flight?.animations !== animations) return; // stopped already
        if (opening) land();
        else finishClosing();
    }, () => {});
}

/** End the viewer's opening or closing where it is going, at once. */
function land() {
    if (!flight) return;
    for (const animation of flight.animations) animation.cancel();
    if (flight.card) flight.card.style.visibility = '';
    Elements.lightbox.style.removeProperty('--dismiss');
    flight = null;
}

function releaseVideo(video) {
    if (!video) return;
    video.onerror = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.remove();
}

export function openLightbox(idx) {
    if (!State.filteredImages[idx]) return;
    finishClosing();
    land();
    State.lightboxScrollY = window.scrollY;
    State.currentImageIndex = idx;
    openedFilename = State.filteredImages[idx].filename;
    shownFilename = null;
    const card = cardPicture(idx);
    updateLightboxContent();
    Elements.lightbox.classList.add('active');
    document.body.style.overflow = 'hidden';
    if (!lightboxHistoryPushed) {
        ignoringPop = 0; // any pending history.back() from a quick close is superseded by pushState
        history.pushState({ ...history.state, imgyLightbox: true }, '');
        lightboxHistoryPushed = true;
    }
    flyViewer(card, true);
}

export function closeLightbox({ fromHistory = false } = {}) {
    if (!Elements.lightbox.classList.contains('active')) return;
    // The file closes from wherever a drag, the zoom or the opening has it
    const media = shownMedia();
    const from = getComputedStyle(media).transform;
    const dismiss = parseFloat(getComputedStyle(Elements.lightbox).getPropertyValue('--dismiss')) || 0;
    land();
    if (media.tagName === 'VIDEO') media.pause();
    closeLightboxTagFlyup();
    shownVersion++;
    shownFilename = null;
    cancelSettledWork();
    clearTimeout(exifTimer);
    exifController?.abort();
    exifController = null;
    abortInFlight();
    const restoreFilename = getCurrentLightboxImage()?.filename;
    const movedInLightbox = restoreFilename && restoreFilename !== openedFilename;
    openedFilename = null;
    cancelDrag();
    dropArriving();
    Elements.lightboxImage.style.visibility = '';
    // It stays on screen while it flies back (.closing), but is closed for everything else
    Elements.lightbox.classList.replace('active', 'closing');
    document.body.style.overflow = '';
    resetZoom();
    clearCardFocus(); // the redraw may leave the old outline on a card that keys no longer act on
    applyFilters();
    // Arrow keys carry on from the file that was open (the redraw may have moved it)
    const restoreIdx = restoreFilename ? State.filteredImages.findIndex(img => img.filename === restoreFilename) : -1;
    State.focusedCardIndex = restoreIdx;
    if (movedInLightbox && restoreIdx >= 0) {
        State.lightboxScrollY = null;
        scrollToIndex(restoreIdx);
    } else if (State.lightboxScrollY != null) {
        window.scrollTo(0, State.lightboxScrollY);
        State.lightboxScrollY = null;
    }
    flyViewer(cardPicture(State.focusedCardIndex), false, from, dismiss);
    if (!fromHistory && lightboxHistoryPushed) {
        lightboxHistoryPushed = false;
        ignoringPop++;
        history.back();
    } else if (fromHistory) {
        lightboxHistoryPushed = false;
    }
}

/** Take the viewer off the screen once it has flown back into the gallery, letting go of what it held. */
function finishClosing() {
    if (!Elements.lightbox.classList.contains('closing')) return;
    land();
    Elements.lightbox.classList.remove('closing');
    releaseVideo(Elements.lightboxContent.querySelector('video.lightbox-video'));
    Elements.lightboxExif.textContent = '';
    Elements.lightboxImage.removeAttribute('src'); // lets the browser drop the decoded original
    Elements.lightboxAmbient.removeAttribute('src');
    fadingAmbient?.remove();
    Elements.lightboxStrip.textContent = '';
}

export function setLightboxFavoriteState(isFavorite) {
    setToggleButtonState(Elements.lightboxFavoriteBtn, isFavorite);
    setToggleButtonState(Elements.lightboxFavoriteTab, isFavorite);
}

export function updateLightboxContent() {
    const img = getCurrentLightboxImage();
    if (!img) return;

    const now = performance.now();
    const rapid = now - lastStepAt < RAPID_STEP_MS;
    lastStepAt = now;

    const fullUrl = img.url;
    const displayUrl = previewUrlFor(img);
    const videoMode = isVideo(img.filename);
    cancelSettledWork();
    abortInFlight(videoMode ? new Set() : new Set([displayUrl, fullUrl]));
    const version = ++shownVersion;

    // Remove any existing video element cleanly so hardware decoders / streams are released
    releaseVideo(Elements.lightboxContent.querySelector('video.lightbox-video'));

    if (videoMode) {
        shownFilename = img.filename;
        Elements.lightboxImage.style.display = 'none';
        Elements.lightboxImage.removeAttribute('src'); // drops the last picture while the video plays
        Elements.resetZoomBtn.style.display = 'none';
        resetZoom();
        dropArriving();
        Elements.lightboxImage.style.visibility = '';

        const video = document.createElement('video');
        video.className = 'lightbox-video';
        video.controls = true;
        video.preload = 'metadata';
        video.src = fullUrl;
        video.poster = img.thumbnail_url;
        fitToFile(video, img); // else it opens at the poster's size and grows once the video's own size is known
        video.onerror = () => { if (version === shownVersion) showToast('This video format may not be supported by your browser'); };
        // Once its metadata is ready, warm the next file as images do
        video.addEventListener('loadedmetadata', () => { if (version === shownVersion) scheduleSettledWork(version); }, { once: true });
        Elements.lightboxContent.insertBefore(video, Elements.prevImageBtn);
    } else {
        Elements.resetZoomBtn.style.display = '';
        const stillShown = () => version === shownVersion;
        const scheduleAfterFrame = () => requestAnimationFrame(() => { if (stillShown()) scheduleSettledWork(version); });
        const fullEntry = imageCache.get(fullUrl);
        const displayEntry = imageCache.get(displayUrl);

        if (fullEntry?.decoded || Elements.lightboxImage.getAttribute('src') === fullUrl) {
            if (fullEntry) touchCache(fullUrl, fullEntry);
            showImage(img, fullUrl);
            scheduleAfterFrame();
        } else if (displayUrl !== fullUrl && displayEntry?.decoded) {
            touchCache(displayUrl, displayEntry);
            showImage(img, displayUrl);
            scheduleAfterFrame();
        } else {
            const entry = loadCached(displayUrl, estimatedBytes(img, displayUrl !== fullUrl));
            let settled = false;
            const showThumb = () => {
                if (!stillShown() || settled) return;
                const thumb = new Image();
                thumb.src = img.thumbnail_url;
                const draw = () => { if (stillShown() && !settled) showImage(img, img.thumbnail_url); };
                if (thumb.complete && thumb.naturalWidth) draw();
                else thumb.decode().then(draw, () => {});
            };
            // Wait a tiny grace window before flashing the blurred thumbnail: HTTP-cached or fast-LAN
            // decodes finish within ~10-35 ms and then appear straight away with zero blur flash.
            // On opening nothing is up to wait behind, and flyViewer() measures the picture next, so
            // the thumbnail goes up now and gives it the file's size.
            let thumbTimer = 0;
            if (shownFilename === null) showImage(img, img.thumbnail_url);
            else thumbTimer = setTimeout(showThumb, GRACE_THUMB_MS);
            entry.promise.then((ok) => {
                clearTimeout(thumbTimer);
                if (!stillShown()) return;
                settled = true;
                if (ok && entry.img.naturalWidth) {
                    showImage(img, displayUrl);
                    scheduleAfterFrame();
                } else if (displayUrl !== fullUrl) {
                    // Preview failed: fall back directly to the untouched original
                    ensureFullResolution({ urgent: true });
                    scheduleAfterFrame();
                } else {
                    // Original failed: leave thumbnail up, unblurred
                    showImage(img, img.thumbnail_url);
                    Elements.lightboxImage.classList.remove('switching');
                    scheduleAfterFrame();
                }
            });
        }
    }

    showAmbient(img.thumbnail_url, rapid);
    renderLightboxStrip();
    Elements.lightboxHeaderFilename.textContent = getImageBaseName(img.filename);
    Elements.lightboxHeaderExt.textContent = getExtension(img.filename);
    Elements.lightboxPosition.innerHTML = `${State.currentImageIndex + 1} of ${State.filteredImages.length}<span class="lb-pos-hint"> · swipe to browse</span>`;
    setLightboxFavoriteState(!!img.is_favorite);

    for (const link of [Elements.lightboxDownloadBtn, Elements.lightboxDownloadTab]) {
        link.href = img.url;
        link.download = getDisplayFilename(img.filename);
    }

    renderLightboxTagBar(img.tags || [], img.filename);
    renderLightboxMeta(img);
    renderLightboxExif(img, rapid);
}

/** The blurred glow behind the file: the last file's fades out over it instead of the whole room changing colour in one frame. */
function showAmbient(url, skipFade = false) {
    const ambient = Elements.lightboxAmbient;
    const last = ambient.getAttribute('src');
    if (last === url) return;
    fadingAmbient?.remove(); // arrowing quickly fades from the newest glow only
    if (last && !skipFade && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        const fading = fadingAmbient = ambient.cloneNode();
        fading.removeAttribute('id');
        ambient.after(fading);
        fading.animate({ opacity: 0 }, { duration: 400, easing: 'ease' }).finished.then(() => fading.remove(), () => {});
    }
    ambient.src = url;
}

/** The thumbnails of the files on either side, to jump to; hidden when the file is alone. Reuses DOM nodes to avoid flicker. */
function renderLightboxStrip() {
    const strip = Elements.lightboxStrip;
    const files = State.filteredImages;
    const current = State.currentImageIndex;
    if (files.length <= 1) { strip.textContent = ''; return; }
    const first = Math.max(0, current - STRIP_REACH);
    const last = Math.min(files.length - 1, current + STRIP_REACH);

    const existing = new Map();
    for (const btn of strip.children) {
        existing.set(`${btn.dataset.idx}:${btn.firstElementChild?.getAttribute('src')}`, btn);
    }
    const desired = [];
    for (let idx = first; idx <= last; idx++) {
        const file = files[idx];
        const key = `${idx}:${file.thumbnail_url}`;
        let btn = existing.get(key);
        if (!btn) {
            btn = document.createElement('button');
            btn.type = 'button';
            btn.setAttribute('role', 'listitem');
            btn.dataset.idx = idx;
            btn.setAttribute('aria-label', getDisplayFilename(file.filename));
            const thumb = document.createElement('img');
            thumb.src = file.thumbnail_url;
            thumb.alt = '';
            thumb.draggable = false;
            btn.append(thumb);
        } else {
            existing.delete(key);
        }
        if (idx === current) btn.setAttribute('aria-current', 'true');
        else btn.removeAttribute('aria-current');
        desired.push(btn);
    }
    for (const stale of existing.values()) stale.remove();
    desired.forEach((btn, i) => {
        if (strip.children[i] !== btn) strip.insertBefore(btn, strip.children[i] || null);
    });
}

function describeType(filename) {
    const ext = getExtension(filename).slice(1).toLowerCase();
    if (isVideo(filename)) return `${ext.toUpperCase()} video`;
    return FILE_TYPES[ext] || ext.toUpperCase() || 'Unknown';
}

function formatLongDate(seconds) {
    const d = new Date(seconds * 1000);
    return isNaN(d) ? '' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function groupSize(filename) {
    const gid = State.filenameToGroup[filename];
    return gid ? (State.groupSizes[gid] || 0) : 0;
}

export function renderLightboxMeta(img) {
    const gSize = groupSize(img.filename);
    const rows = [
        ['Type', esc(describeType(img.filename))],
        ['Size', esc(formatFileSize(img.size) || '—')],
        ['Dimensions', img.width && img.height ? `${img.width} × ${img.height}` : '—'],
        ['Added', esc(img.modified ? formatLongDate(img.modified) : '—')],
        ['Group', gSize > 1 ? esc(formatCount(gSize, 'file')) : '—'],
        ['Path', `<code>${esc(img.filename)}</code>`]
    ];
    Elements.lightboxMeta.innerHTML = rows.map(([label, value]) => `<tr><td>${label}</td><td>${value}</td></tr>`).join('');

    // The one-line summary the phone sheet shows while collapsed
    const parts = [describeType(img.filename)];
    if (img.width && img.height) parts.push(`${img.width} × ${img.height}`);
    if (img.size) parts.push(formatFileSize(img.size));
    if (img.modified) parts.push(formatShortDate(img.modified));
    Elements.lightboxMetaLine.textContent = parts.join(' · ');
}

function applyExifRows(data) {
    const el = Elements.lightboxExif;
    const rows = [];
    if (data.date) {
        // EXIF date format: "YYYY:MM:DD HH:MM:SS" (some cameras insert multiple spaces)
        const parts = data.date.trim().split(/\s+/);
        const datePart = parts[0]?.replace(/:/g, '-');
        const d = new Date(datePart + (parts[1] ? 'T' + parts[1] : 'T00:00:00'));
        if (!isNaN(d)) rows.push(['Taken', d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })]);
    }
    if (data.camera) rows.push(['Camera', data.camera]);
    const exposure = [data.aperture, data.shutter, data.iso].filter(Boolean).join(' · ');
    if (exposure) rows.push(['Exposure', exposure]);
    if (data.focal_length) rows.push(['Focal length', data.focal_length]);
    if (!rows.length) {
        el.textContent = 'No camera data (EXIF) in this file.';
        return;
    }
    Elements.lightboxMeta.insertAdjacentHTML('beforeend', rows.map(([label, value]) => `<tr class="exif"><td>${esc(label)}</td><td>${esc(value)}</td></tr>`).join(''));
}

function renderLightboxExif(img, debounce = false) {
    clearTimeout(exifTimer);
    exifTimer = 0;
    exifController?.abort();
    exifController = null;
    Elements.lightboxExif.textContent = '';
    Elements.lightboxMeta.querySelectorAll('tr.exif').forEach(tr => tr.remove());
    if (!img || isVideo(img.filename)) return;

    const cacheKey = img.url;
    if (exifCache.has(cacheKey)) {
        const cached = exifCache.get(cacheKey);
        exifCache.delete(cacheKey);
        exifCache.set(cacheKey, cached);
        applyExifRows(cached);
        return;
    }

    const filename = img.filename;
    const queryIndex = img.url.indexOf('?');
    const versionQuery = queryIndex >= 0 ? img.url.slice(queryIndex) : '';
    const fetchExif = async () => {
        const isStale = () => getCurrentLightboxImage()?.url !== cacheKey || !Elements.lightbox.classList.contains('active');
        const controller = new AbortController();
        exifController = controller;
        try {
            const res = await fetch(`/api/exif/${encodePath(filename)}${versionQuery}`, { signal: controller.signal });
            if (!res.ok || isStale()) return;
            const data = await res.json();
            if (isStale()) return;
            exifCache.set(cacheKey, data);
            if (exifCache.size > EXIF_CACHE_MAX) exifCache.delete(exifCache.keys().next().value);
            applyExifRows(data);
        } catch {
            // Aborted or EXIF unavailable — silently skip
        } finally {
            if (exifController === controller) exifController = null;
        }
    };

    if (debounce) {
        exifTimer = setTimeout(() => {
            if (getCurrentLightboxImage()?.url === cacheKey && Elements.lightbox.classList.contains('active')) fetchExif();
        }, 120);
    } else {
        fetchExif();
    }
}

export function renderLightboxTagBar(tags, filename) {
    const container = Elements.lightboxTagBarTags;
    container.innerHTML = '';
    if (tags.length) Elements.lightboxTagTab.dataset.count = tags.length; // phones show it on the Tags tab
    else delete Elements.lightboxTagTab.dataset.count;
    if (!tags.length) container.insertAdjacentHTML('beforeend', '<span class="lb-empty">No tags yet.</span>');
    tags.forEach(t => {
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.innerHTML = `<button class="chip-label" type="button" title="Show files tagged ${esc(t)}">${esc(t)}</button><button class="chip-x" type="button" title="Remove" aria-label="Remove tag ${esc(t)}"><svg class="i" aria-hidden="true"><use href="#i-x"/></svg></button>`;
        chip.querySelector('.chip-label').addEventListener('click', () => {
            const showing = !State.activeTags.has(t);
            toggleTagFilter(t);
            closeLightbox();
            showToast(showing ? `Showing files tagged "${t}"` : `Removed the "${t}" filter`);
        });
        chip.querySelector('.chip-x').addEventListener('click', () => removeTags([filename], [t]));
        container.appendChild(chip);
    });
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'chip chip-add';
    add.title = 'Edit tags (T)';
    add.innerHTML = '+ Add<kbd class="kbd kbd-sm">T</kbd>';
    add.addEventListener('click', openLightboxTagFlyup);
    container.appendChild(add);
}

// The picture rests in the middle of the content box, which the padding pushes up (more room below,
// for the filmstrip or the phone bar). A zoomed picture can pan until each edge reaches the edge of
// the box it is clipped to, or, on phones, the top of the bar that stays over the bottom.
function updateCachedDimensions() {
    const content = Elements.lightboxContent;
    const box = content.getBoundingClientRect();
    const { paddingLeft, paddingRight, paddingTop, paddingBottom } = getComputedStyle(content);
    const restX = box.left + (parseFloat(paddingLeft) + content.clientWidth - parseFloat(paddingRight)) / 2;
    const restY = box.top + (parseFloat(paddingTop) + content.clientHeight - parseFloat(paddingBottom)) / 2;
    const panel = document.querySelector('.lb-panel').getBoundingClientRect();
    const barOver = panel.left < box.right && panel.right > box.left && panel.top < box.bottom;
    State.dimensions = {
        imgWidth: Elements.lightboxImage.offsetWidth,
        imgHeight: Elements.lightboxImage.offsetHeight,
        restX, restY,
        left: box.left - restX,
        right: box.right - restX,
        top: box.top - restY,
        bottom: (barOver ? Math.max(box.top, panel.top) : box.bottom) - restY
    };
}

// Where a pan may take the picture's centre: while it is bigger than the area, until an edge meets
// the area's edge; while it is smaller, it stays put unless that leaves part of it outside.
function clampPan(t, half, low, high) {
    const min = high - half, max = low + half;
    return min <= max ? Math.min(Math.max(t, min), max) : Math.min(Math.max(0, max), min);
}

// Core transform: clamp + apply. Call directly (from rAF) or via updateTransform().
function applyTransform() {
    const { scale, translateX, translateY } = State.zoom;
    const d = State.dimensions;
    let tx = 0, ty = 0;
    if (scale > 1) {
        tx = clampPan(translateX, d.imgWidth * scale / 2, d.left, d.right);
        ty = clampPan(translateY, d.imgHeight * scale / 2, d.top, d.bottom);
    }
    State.zoom.translateX = tx; State.zoom.translateY = ty;
    Elements.lightbox.classList.toggle('zoomed-view', scale > 1);
    Elements.resetZoomBtn.classList.toggle('visible', scale !== 1 || tx !== 0 || ty !== 0);
    Elements.lightboxImage.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
}

// Deferred version for event handlers (panning, pinch) that fire outside rAF.
function updateTransform() {
    if (State.transformPending) return;
    State.transformPending = true;
    requestAnimationFrame(() => {
        applyTransform();
        State.transformPending = false;
    });
}

// Zoom at least 10x, and far enough that a big image's own pixels can reach 4 screen pixels
function maxZoom() {
    const nativeWidth = getCurrentLightboxImage()?.width || Elements.lightboxImage.naturalWidth;
    return Math.max(10, 4 * nativeWidth / (State.dimensions.imgWidth || Infinity));
}

function zoomToward(newScale, focalX, focalY) {
    const oldScale = State.zoom.scale;
    newScale = Math.min(Math.max(1, newScale), maxZoom());
    if (newScale === oldScale) return;
    if (newScale > 1) ensureFullResolution({ urgent: true });
    const cx = focalX - State.dimensions.restX;
    const cy = focalY - State.dimensions.restY;
    const ratio = newScale / oldScale;
    State.zoom.translateX = cx - ratio * (cx - State.zoom.translateX);
    State.zoom.translateY = cy - ratio * (cy - State.zoom.translateY);
    State.zoom.scale = newScale;
}

// Smooth wheel zoom: accumulate target, lerp in log-space each frame.
function startSmoothZoom(factor, focalX, focalY) {
    const sz = State.zoom;
    if (!sz._smoothTarget) sz._smoothTarget = sz.scale;
    sz._smoothTarget = Math.min(Math.max(1, sz._smoothTarget * factor), maxZoom());
    if (sz._smoothTarget > 1) ensureFullResolution({ urgent: true });
    sz._focalX = focalX;
    sz._focalY = focalY;
    if (sz._smoothRAF) return;
    Elements.lightboxImage.classList.add('zooming');
    const animate = () => {
        const logCur = Math.log(sz.scale);
        const logTgt = Math.log(sz._smoothTarget);
        const logDiff = logTgt - logCur;
        if (Math.abs(logDiff) < 0.003) {
            zoomToward(sz._smoothTarget, sz._focalX, sz._focalY);
            applyTransform();
            sz._smoothRAF = 0;
            sz._smoothTarget = null;
            Elements.lightboxImage.classList.remove('zooming');
            return;
        }
        const next = Math.exp(logCur + logDiff * 0.2);
        zoomToward(next, sz._focalX, sz._focalY);
        applyTransform();
        sz._smoothRAF = requestAnimationFrame(animate);
    };
    sz._smoothRAF = requestAnimationFrame(animate);
}

/** Zoom toward the centre of the viewer by `factor` (used by + / - keyboard shortcuts). */
export function zoomBy(factor) {
    if (!Elements.lightbox.classList.contains('active') || Elements.lightboxImage.style.display === 'none') return;
    updateCachedDimensions();
    startSmoothZoom(factor, State.dimensions.restX, State.dimensions.restY);
}

/** Toggle between 1:1 native image pixels (accounting for devicePixelRatio) and fit-to-viewer. */
export function zoomActualPixels() {
    const img = getCurrentLightboxImage();
    if (!img || isVideo(img.filename) || !Elements.lightbox.classList.contains('active')) return;
    updateCachedDimensions();
    const fittedWidth = State.dimensions.imgWidth;
    const nativeWidth = img.width || Elements.lightboxImage.naturalWidth;
    if (!fittedWidth || !nativeWidth) return;
    const target = Math.min(maxZoom(), (nativeWidth / (window.devicePixelRatio || 1)) / fittedWidth);
    if (target <= 1.05 || Math.abs(State.zoom.scale - target) / target < 0.08) {
        resetZoom();
        return;
    }
    ensureFullResolution({ urgent: true });
    const factor = target / (State.zoom._smoothTarget || State.zoom.scale);
    startSmoothZoom(factor, State.dimensions.restX, State.dimensions.restY);
}

/** Play or pause the open video for Space. False with no video, or with one that has focus: the browser's own controls take Space there, and doing it here too would undo it. */
export function toggleLightboxVideo() {
    const video = Elements.lightboxContent.querySelector('video.lightbox-video');
    if (!video || document.activeElement === video) return false;
    if (video.paused) video.play().catch(() => {});
    else video.pause();
    return true;
}

export function jumpToImage(index) {
    const len = State.filteredImages.length;
    if (!len) return;
    const clamped = Math.min(Math.max(0, index), len - 1);
    if (clamped === State.currentImageIndex) return;
    lastNavDir = clamped > State.currentImageIndex ? 1 : -1;
    closeLightboxTagFlyup();
    State.currentImageIndex = clamped;
    updateLightboxContent();
}

/** Zoom a fitted image in toward a point, or a zoomed one back out to fit. */
function toggleZoom(x, y) {
    if (State.zoom.scale > 1) return resetZoom();
    updateCachedDimensions();
    startSmoothZoom(TAP_ZOOM, x, y);
}

export function resetZoom() {
    Elements.lightboxImage.classList.remove('zooming');
    if (State.zoom._smoothRAF) cancelAnimationFrame(State.zoom._smoothRAF);
    State.zoom = { scale: 1, translateX: 0, translateY: 0, isDragging: false, startX: 0, startY: 0, lastTouchDist: 0 };
    applyTransform();
}

/** The picture or video on show, which a drag moves. */
function shownMedia() {
    return Elements.lightboxContent.querySelector('video.lightbox-video') || Elements.lightboxImage;
}

/** The glow of the file `dir` steps away, over the shown file's, faded out until a drag brings it in. */
function makeGlow(dir) {
    const files = State.filteredImages;
    const glow = Elements.lightboxAmbient.cloneNode();
    glow.removeAttribute('id');
    glow.removeAttribute('style'); // the room's glow may be mid hand-over
    glow.src = files[(State.currentImageIndex + dir + files.length) % files.length].thumbnail_url;
    glow.style.transition = 'none';
    glow.style.setProperty('--glow', 0);
    Elements.lightboxAmbient.after(glow);
    return glow;
}

/** The room's glow as it is without a drag: all there, and fading as it changes. */
function restoreAmbient() {
    const ambient = Elements.lightboxAmbient;
    ambient.style.removeProperty('--under');
    getComputedStyle(ambient).opacity; // applies it while transitions are still off
    ambient.style.transition = '';
}

function dropArriving() {
    arriving?.remove();
    arriving = null;
}

/** The file `dir` steps away, drawn centred where the shown file is, ready to slide in. */
function makePeek(dir) {
    const files = State.filteredImages;
    const file = files[(State.currentImageIndex + dir + files.length) % files.length];
    const peek = document.createElement('img');
    peek.className = 'lb-peek';
    peek.alt = '';
    peek.draggable = false;
    // Highest quality already decoded in LRU: original, else 2400px preview, else gallery thumbnail
    const previewUrl = previewUrlFor(file);
    peek.src = imageCache.get(file.url)?.decoded ? file.url
        : imageCache.get(previewUrl)?.decoded ? previewUrl
        : file.thumbnail_url;
    fitToFile(peek, file);
    Elements.lightboxContent.append(peek);
    const media = shownMedia();
    peek.style.left = `${media.offsetLeft + (media.offsetWidth - peek.offsetWidth) / 2}px`;
    peek.style.top = `${media.offsetTop + (media.offsetHeight - peek.offsetHeight) / 2}px`;
    return peek;
}

/** Draw the drag with the finger (dx, dy) from where it went down: the files slid sideways, or the file pulled down. */
function drawDrag(dx, dy) {
    drag.dx = dx;
    drag.dy = dy;
    const media = shownMedia();
    media.style.transition = 'none'; // the img's transform transition would trail the finger (and outlast the touch)
    if (drag.mode === 'browse') {
        const span = Elements.lightboxContent.clientWidth + PEEK_GAP;
        // nothing to slide in: it gives a little and comes back; and only the files either side are drawn
        const x = State.filteredImages.length > 1 ? Math.min(Math.max(dx, -span), span) : dx * 0.3;
        media.style.transform = `translateX(${x}px)`;
        if (arriving) arriving.style.transform = `translateX(${x}px)`; // standing in for the shown file
        for (const [dir, peek] of drag.peeks) peek.style.transform = `translateX(${x + dir * span}px)`;
        let incoming = 0;
        for (const [dir, glow] of drag.glows) {
            const progress = Math.min(Math.max(-dir * x / span, 0), 1);
            glow.style.setProperty('--glow', progress);
            incoming = Math.max(incoming, progress);
        }
        Elements.lightboxAmbient.style.setProperty('--under', incoming);
    } else {
        const progress = Math.min(Math.max(dy / Elements.lightboxContent.clientHeight, 0), 1);
        media.style.transform = `translate(${dx}px, ${dy < 0 ? dy * 0.3 : dy}px) scale(${1 - progress * 0.4})`;
        Elements.lightbox.style.setProperty('--dismiss', Math.min(progress * 2, 1));
    }
}

/** Glide the drag from where it is to (toX, toY), starting at `speed` (px/ms) if the finger was moving that way, then call `done`. */
function settleDrag(toX, toY, done, speed = 0) {
    const fromX = drag.dx, fromY = drag.dy;
    const distance = Math.hypot(toX - fromX, toY - fromY);
    // An ease-out cubic starts at 3 × distance / duration, so this picks up the finger's speed
    const duration = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0
        : speed > 0.1 ? Math.min(Math.max(3 * distance / speed, 160), 400) : SETTLE_MS;
    const start = performance.now();
    const step = now => {
        const t = duration ? Math.min((now - start) / duration, 1) : 1;
        const eased = 1 - (1 - t) ** 3;
        drawDrag(fromX + (toX - fromX) * eased, fromY + (toY - fromY) * eased);
        if (t < 1) drag.frame = requestAnimationFrame(step);
        else done();
    };
    drag.frame = requestAnimationFrame(step);
}

/** Put everything a drag moved back as it was, at once. */
function cancelDrag() {
    if (!drag) return;
    cancelAnimationFrame(drag.frame);
    for (const [, el] of [...drag.peeks, ...drag.glows]) el.remove();
    restoreAmbient();
    const media = shownMedia();
    media.style.transform = media === Elements.lightboxImage ? 'translate(0px, 0px) scale(1)' : '';
    getComputedStyle(media).transform; // applies it while transitions are still off
    media.style.transition = '';
    Elements.lightboxImage.classList.remove('dragging');
    Elements.lightbox.style.removeProperty('--dismiss');
    drag = null;
}

/** Draw the files on either side and their glows, for a sideways drag. */
function startBrowse() {
    drag.mode = 'browse';
    Elements.lightboxImage.classList.add('dragging');
    if (State.filteredImages.length <= 1) return;
    for (const dir of [1, -1]) {
        drag.peeks.set(dir, makePeek(dir));
        drag.glows.set(dir, makeGlow(dir));
    }
    Elements.lightboxAmbient.style.transition = 'none';
}

/** Make the file `dir` steps away the shown one, its neighbour (now in the middle) standing in until it is up. */
function handOver(dir) {
    if (State.filteredImages.length <= 1) { cancelDrag(); return; }
    dropArriving();
    arriving = drag.peeks.get(dir) || null;
    drag.peeks.delete(dir);
    const glow = drag.glows.get(dir);
    drag.glows.delete(dir);
    if (arriving) Elements.lightboxImage.style.visibility = 'hidden';
    cancelDrag();
    // and the room takes the new file's glow, with the copy that faded in on top until it can draw
    if (glow) {
        const version = shownVersion;
        const ambient = Elements.lightboxAmbient;
        ambient.style.transition = 'none';
        ambient.style.setProperty('--under', 1);
        ambient.src = glow.getAttribute('src'); // as showAmbient() will compare it
        ambient.decode().catch(() => {}).then(() => requestAnimationFrame(() => {
            glow.remove();
            if (!drag && version === shownVersion && Elements.lightbox.classList.contains('active')) restoreAmbient();
        }));
    }
    navigateImage(dir);
}

/**
 * A finger down while the last drag is still gliding catches the files where they are, so you can
 * swipe on through without waiting. A glide on to the next file finishes its hand-over at once and
 * the new drag starts from wherever that file had got to.
 */
function takeOver(touch, time) {
    cancelAnimationFrame(drag.frame);
    drag.frame = 0;
    if (drag.committing) {
        const span = Elements.lightboxContent.clientWidth + PEEK_GAP;
        const offset = drag.dx + drag.committing * span; // where the file coming in had got to
        handOver(drag.committing);
        drag = { mode: null, vx: 0, vy: 0, peeks: new Map(), glows: new Map() };
        startBrowse();
        drawDrag(offset, 0);
    }
    Object.assign(drag, { x: touch.clientX - drag.dx, y: touch.clientY - drag.dy, time, vx: 0, vy: 0 });
}

/** Let go of a drag: on to the next file, closed, or back where it started, by how far and how fast it went. */
function endDrag() {
    const { mode, dx, dy, vx, vy } = drag;
    const content = Elements.lightboxContent;
    if (mode === 'browse' && State.filteredImages.length > 1) {
        // A flick goes on to the neighbour that way, even one caught before it got to the middle,
        // so quick flicks go through a file each; a slower drag goes on past a fifth of the width
        const flick = Math.abs(vx) > 0.4 ? Math.sign(vx) : 0;
        const dir = flick ? -flick : Math.abs(dx) > content.clientWidth * 0.2 ? -Math.sign(dx) : 0;
        if (dir) {
            drag.committing = dir;
            settleDrag(-dir * (content.clientWidth + PEEK_GAP), 0, () => handOver(dir), Math.sign(vx) === -dir ? Math.abs(vx) : 0);
        } else {
            settleDrag(0, 0, cancelDrag, Math.sign(vx) === -Math.sign(dx) ? Math.abs(vx) : 0);
        }
        return;
    } else if (mode === 'close' && (dy > content.clientHeight * 0.15 || vy > 0.5)) {
        closeLightbox(); // the file flies from under the finger back into its card
        return;
    }
    settleDrag(0, 0, cancelDrag);
}

export function navigateImage(dir) {
    if (State.filteredImages.length <= 1) return;
    lastNavDir = dir < 0 ? -1 : 1;
    closeLightboxTagFlyup();

    // filteredImages is already in grid order, with group members next to each other
    State.currentImageIndex = (State.currentImageIndex + dir + State.filteredImages.length) % State.filteredImages.length;

    updateLightboxContent();
}

let replacedFilename; // the file the open file picker's choice will replace

/** Ask for the file that takes `filename`'s place. */
export function pickReplacement(filename) {
    replacedFilename = filename;
    Elements.replaceInput.click();
}

export function initLightbox() {
    setLightboxFavoriteState(false);

    Elements.closeLightboxBtn.addEventListener('click', () => closeLightbox());
    Elements.lightboxBackBtn.addEventListener('click', () => closeLightbox());
    Elements.lightboxStrip.addEventListener('click', (e) => {
        const button = e.target.closest('button');
        if (!button || button.hasAttribute('aria-current')) return;
        jumpToImage(Number(button.dataset.idx));
    });
    const warmStripButton = (e) => {
        const button = e.target.closest('button[data-idx]');
        if (!button || button.hasAttribute('aria-current')) return;
        warmImage(State.filteredImages[Number(button.dataset.idx)]);
    };
    Elements.lightboxStrip.addEventListener('pointerover', warmStripButton);
    Elements.lightboxStrip.addEventListener('focusin', warmStripButton);
    Elements.lightboxContent.addEventListener('click', (e) => {
        if (pannedWithMouse) { pannedWithMouse = false; return; }
        if (e.target === Elements.lightboxContent && State.zoom.scale <= 1) closeLightbox();
    });
    window.addEventListener('popstate', () => {
        if (ignoringPop > 0) { ignoringPop--; return; }
        if (Elements.lightbox.classList.contains('active')) closeLightbox({ fromHistory: true });
    });
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) return;
        // Release decoded bitmaps beyond the open image when backgrounded (keeps mobile RAM healthy)
        const keep = protectedCacheUrls();
        for (const [url, entry] of [...imageCache]) {
            if (keep.has(url)) continue;
            if (!entry.decoded) entry.img.removeAttribute('src');
            entry.aborted = true;
            imageCache.delete(url);
        }
    });
    Elements.prevImageBtn.addEventListener('click', () => navigateImage(-1));
    Elements.nextImageBtn.addEventListener('click', () => navigateImage(1));
    Elements.resetZoomBtn.addEventListener('click', resetZoom);
    Elements.lightboxImage.addEventListener('dblclick', e => toggleZoom(e.clientX, e.clientY));

    const startRename = () => {
        const img = getCurrentLightboxImage();
        if (img) startHeaderInlineRename(img, Elements.lightboxHeaderFilename);
    };
    Elements.lightboxHeaderFilename.addEventListener('click', startRename);
    Elements.lightboxHeaderFilename.addEventListener('keydown', e => { if (e.key === 'Enter') startRename(); });

    const trash = () => deleteImage(State.currentImageIndex);
    const favorite = async () => {
        const img = getCurrentLightboxImage();
        if (!img) return;
        const isFav = await toggleFavorite(img.filename);
        updateLocalState(img.filename, { is_favorite: isFav });
    };
    Elements.lightboxHeaderDeleteBtn.addEventListener('click', trash);
    Elements.lightboxDeleteTab.addEventListener('click', trash);
    Elements.lightboxTagBtn.addEventListener('click', toggleLightboxTagFlyup);
    Elements.lightboxTagTab.addEventListener('click', toggleLightboxTagFlyup);
    Elements.lightboxFavoriteBtn.addEventListener('click', favorite);
    Elements.lightboxFavoriteTab.addEventListener('click', favorite);
    const replaceShown = () => pickReplacement(getCurrentLightboxImage()?.filename);
    Elements.lightboxReplaceBtn.addEventListener('click', replaceShown);
    Elements.lightboxReplaceTab.addEventListener('click', replaceShown);
    Elements.replaceInput.addEventListener('change', () => {
        const file = Elements.replaceInput.files[0];
        Elements.replaceInput.value = ''; // so picking the same file again still fires a change
        if (file && State.imagesByFilename.has(replacedFilename)) replaceImage(replacedFilename, file);
    });

    Elements.lightboxContent.addEventListener('wheel', (e) => {
        if (!Elements.lightbox.classList.contains('active')) return;
        if (Elements.lightboxImage.style.display === 'none') return;
        e.preventDefault();
        updateCachedDimensions();
        // Normalize deltaY across input devices (trackpad vs notched wheel)
        let dy = e.deltaY;
        if (e.deltaMode === 1) dy *= 16;       // line mode → pixels
        else if (e.deltaMode === 2) dy *= 100;  // page mode → pixels
        // Scale factor proportional to scroll amount: ~12% per 100px notch
        const factor = Math.exp(-dy * 0.0012);
        startSmoothZoom(factor, e.clientX, e.clientY);
    }, { passive: false });

    Elements.lightboxContent.addEventListener('mousedown', (e) => {
        pannedWithMouse = false; // on every press: a pan let go outside the picture area got no click to clear it
        if (State.zoom.scale <= 1 || e.target.closest('button, a, video, #lightboxStrip')) return;
        State.zoom.isDragging = true;
        State.zoom.startX = e.clientX - State.zoom.translateX;
        State.zoom.startY = e.clientY - State.zoom.translateY;
        Elements.lightboxContent.style.cursor = 'grabbing';
        Elements.lightboxImage.classList.add('dragging');
    });

    window.addEventListener('mousemove', (e) => {
        if (!State.zoom.isDragging) return;
        pannedWithMouse = true;
        State.zoom.translateX = e.clientX - State.zoom.startX;
        State.zoom.translateY = e.clientY - State.zoom.startY;
        updateTransform();
    });

    window.addEventListener('mouseup', () => {
        State.zoom.isDragging = false;
        Elements.lightboxContent.style.cursor = '';
        Elements.lightboxImage.classList.remove('dragging');
    });

    // Touch support for panning & pinch-to-zoom
    Elements.lightboxContent.addEventListener('touchstart', (e) => {
        if (e.target.closest('button, a, video, #lightboxStrip')) return;
        if (e.touches.length === 1 && drag?.frame && drag.mode === 'browse') {
            takeOver(e.touches[0], e.timeStamp);
            return;
        }
        if (drag?.frame) return; // closing
        if (e.touches.length === 1) {
            const t = e.touches[0];
            if (State.zoom.scale === 1) drag = { x: t.clientX, y: t.clientY, time: e.timeStamp, mode: null, dx: 0, dy: 0, vx: 0, vy: 0, peeks: new Map(), glows: new Map() };
            tapStart = e.target === Elements.lightboxImage ? { x: t.clientX, y: t.clientY, time: e.timeStamp } : null;
            if (State.zoom.scale > 1) {
                State.zoom.isDragging = true;
                State.zoom.startX = e.touches[0].clientX - State.zoom.translateX;
                State.zoom.startY = e.touches[0].clientY - State.zoom.translateY;
                Elements.lightboxImage.classList.add('dragging');
            }
        } else if (e.touches.length === 2) {
            if (Elements.lightboxImage.style.display === 'none') return; // videos do not pinch-zoom
            cancelDrag(); // a pinch is not a swipe
            tapStart = lastTap = null; // nor a tap
            State.zoom.isDragging = false;
            Elements.lightboxImage.classList.add('dragging');
            updateCachedDimensions();
            State.zoom.lastTouchDist = Math.hypot(
                e.touches[0].clientX - e.touches[1].clientX,
                e.touches[0].clientY - e.touches[1].clientY
            );
        }
    }, { passive: true });

    Elements.lightboxContent.addEventListener('touchmove', (e) => {
        if (e.touches.length === 1 && drag && !drag.frame) {
            const t = e.touches[0];
            const dx = t.clientX - drag.x, dy = t.clientY - drag.y;
            if (!drag.mode) {
                if (Math.hypot(dx, dy) < 10) return;
                if (Math.abs(dx) > Math.abs(dy)) startBrowse();
                else {
                    drag.mode = dy > 0 ? 'close' : 'none';
                    Elements.lightboxImage.classList.add('dragging');
                }
            }
            if (drag.mode === 'none') return;
            const elapsed = e.timeStamp - drag.time;
            if (elapsed > 0) { // pixels per ms, mostly the last few moves
                drag.vx = drag.vx * 0.5 + (dx - drag.dx) / elapsed * 0.5;
                drag.vy = drag.vy * 0.5 + (dy - drag.dy) / elapsed * 0.5;
            }
            drag.time = e.timeStamp;
            drawDrag(dx, dy);
        } else if (e.touches.length === 1 && State.zoom.isDragging) {
            State.zoom.translateX = e.touches[0].clientX - State.zoom.startX;
            State.zoom.translateY = e.touches[0].clientY - State.zoom.startY;
            updateTransform();
        } else if (e.touches.length === 2 && Elements.lightboxImage.style.display !== 'none') {
            Elements.lightboxImage.classList.add('zooming');
            const dist = Math.hypot(
                e.touches[0].clientX - e.touches[1].clientX,
                e.touches[0].clientY - e.touches[1].clientY
            );
            if (State.zoom.lastTouchDist > 0) {
                const ratio = dist / State.zoom.lastTouchDist;
                if (Math.abs(ratio - 1) > 0.01) {
                    const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
                    const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
                    zoomToward(State.zoom.scale * ratio, midX, midY);
                    updateTransform();
                    State.zoom.lastTouchDist = dist;
                }
            }
        }
    }, { passive: true });

    Elements.lightboxContent.addEventListener('touchend', (e) => {
        if (e.touches.length === 0 && tapStart) {
            const t = e.changedTouches[0];
            const isTap = e.timeStamp - tapStart.time < DOUBLE_TAP_MS && Math.hypot(t.clientX - tapStart.x, t.clientY - tapStart.y) < 10;
            const isDoubleTap = isTap && lastTap && tapStart.time - lastTap.time < DOUBLE_TAP_MS
                && Math.hypot(t.clientX - lastTap.x, t.clientY - lastTap.y) < DOUBLE_TAP_PX;
            if (isDoubleTap) {
                e.preventDefault(); // the touch handles it, so no dblclick zooms it back
                toggleZoom(t.clientX, t.clientY);
            }
            lastTap = isTap && !isDoubleTap ? { x: t.clientX, y: t.clientY, time: e.timeStamp } : null;
            tapStart = null;
        }
        if (e.touches.length === 0 && drag && !drag.frame) {
            if (drag.mode === 'browse' || drag.mode === 'close') endDrag();
            else drag = null;
        }
        // Seamless pinch→pan: if one finger remains while zoomed, start panning
        if (e.touches.length === 1 && State.zoom.scale > 1) {
            State.zoom.isDragging = true;
            State.zoom.startX = e.touches[0].clientX - State.zoom.translateX;
            State.zoom.startY = e.touches[0].clientY - State.zoom.translateY;
            State.zoom.lastTouchDist = 0;
            Elements.lightboxImage.classList.remove('zooming');
            return;
        }
        State.zoom.isDragging = false;
        State.zoom.lastTouchDist = 0;
        Elements.lightboxImage.classList.remove('dragging');
        Elements.lightboxImage.classList.remove('zooming');
    });

    Elements.lightboxContent.addEventListener('touchcancel', () => { if (!drag?.frame) cancelDrag(); });
    Elements.lightboxImage.addEventListener('load', updateCachedDimensions);

    window.addEventListener('resize', () => {
        if (Elements.lightbox.classList.contains('active')) {
            updateCachedDimensions();
            updateTransform();
        }
    });
    Elements.lightboxImage.addEventListener('error', () => {
        Elements.lightboxImage.classList.remove('switching');
        showToast('Failed to load file');
    });
}
