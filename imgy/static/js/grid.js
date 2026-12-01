/** Gallery grid: image cards, groups, the masonry layout, and the library count above it. */
import { State } from './state.js';
import { Elements } from './dom.js';
import { esc, formatCount, getDisplayFilename, getExtension, getImageBaseName, isVideo } from './utils.js';
import { showError, showToast } from './ui.js';
import { api } from './api.js';
import { reloadDataPreservingScroll } from './data.js';
import { startInlineRename } from './rename.js';
import { clearCardFocus, restoreCardFocus } from './navigation.js';
import { toggleImageSelection, toggleSelectionMode } from './selection.js';
import { deleteImage, toggleFavorite, updateLocalState } from './actions.js';
import { clearAllFilters } from './filters.js';
import { openGalleryTagFlyup } from './flyup.js';
import { openLightbox, pickReplacement, warmImage } from './lightbox.js';
import { toggleShortcutsModal } from './settings.js';
import { llmQueueUpdateUI } from './llm.js';

const BATCH = 60;         // files drawn at a time, so a big library opens as fast as a small one
const PRELOAD_PX = 1500;  // the next batch is drawn when the end of the grid is this close to the bottom of the window
const KEEP_PX = 1500;     // cards further than this above or below the window are taken out of the page

const icon = (name, cls = 'i i-sm') => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

let renderedCount = 0; // the blocks hold the first renderedCount of State.filteredImages
// Each top-level card or group, in display order: { files, first (index in State.filteredImages),
// height (margin included), col, top, el }. Only those near the window have an element (el); the rest keep their
// place, so a deep gallery costs no more to scroll, hover or redraw than a short one.
let blocks = [];
let gridHeight = 0;         // the blocks' height, which layoutBlocks() gives the grid
const heights = new Map();  // measured block heights, margin included, by blockKey(), for the current column width
let columnTracks = '';      // the grid's column sizes the heights were measured at
let heldCard = null;        // the card the card menu is open for

// Thumbnails drawn lately or coming up next, oldest first, each held by an Image. The browser
// forgets a picture once no element shows it, so without this a card taken out of the page and
// drawn again (scrolling back) would load and decode its thumbnail again over a blank box.
const THUMBNAIL_POOL = window.matchMedia('(pointer: coarse)').matches ? 150 : 600;
const thumbnailPool = new Map();

/** Load a thumbnail and keep it in memory, or make one already kept the most recent. */
function holdThumbnail(url) {
    let image = thumbnailPool.get(url);
    thumbnailPool.delete(url);
    if (!image) {
        image = new Image();
        image.src = url;
        image.decode().catch(() => {}); // a broken thumbnail is the card's to show
    }
    thumbnailPool.set(url, image);
    if (thumbnailPool.size > THUMBNAIL_POOL) {
        const oldestKey = thumbnailPool.keys().next().value;
        const oldest = thumbnailPool.get(oldestKey);
        if (oldest) oldest.src = '';
        thumbnailPool.delete(oldestKey);
    }
}

function clearThumbnailPool() {
    for (const img of thumbnailPool.values()) img.src = '';
    thumbnailPool.clear();
}
const blockKey = (block) => block.files.map(img => img.thumbnail_url).join('\n');
const cardsOf = (el) => el.matches('.image-card') ? [el] : [...el.querySelectorAll('.image-card')];
/** The height an element takes up in its column, its bottom margin included (cards and groups differ on phones). */
const outerHeight = (el) => el.getBoundingClientRect().height + (parseFloat(window.getComputedStyle(el).marginBottom) || 0);

function createImageCard(img, idx) {
    const card = document.createElement('div');
    const isSelected = State.selectedImages.has(img.filename);
    const isFocused = State.cardFocusActive && idx === State.focusedCardIndex;
    card.className = `image-card${img.is_favorite ? ' is-fav' : ''}${isSelected ? ' selected' : ''}${isFocused ? ' keyboard-focused' : ''}`;
    card.dataset.filename = img.filename;
    card.dataset.idx = idx;

    const baseName = getImageBaseName(img.filename);
    const ext = getExtension(img.filename);
    const video = isVideo(img.filename);
    // Width and height let the browser reserve the thumbnail's shape before it loads,
    // so the masonry spans are right on the first pass
    const size = img.width && img.height ? ` width="${img.width}" height="${img.height}"` : '';

    card.innerHTML = `
        <div class="card-media">
            <img src="${esc(img.thumbnail_url)}"${size} alt="${esc(baseName)}" draggable="false">
            ${video ? `<span class="card-play">${icon('play', 'i')}${esc(ext.slice(1).toUpperCase())}</span>` : ''}
            <span class="card-check" aria-hidden="true">${icon('check', 'i')}</span>
            <div class="card-actions">
                <button class="card-action-btn tag-btn" type="button" title="Edit tags (T)" aria-label="Edit tags">${icon('tag')}</button>
                <button class="card-action-btn star-btn" type="button" title="Favorite (F)" aria-label="Favorite" aria-pressed="${img.is_favorite ? 'true' : 'false'}">${icon('star')}</button>
            </div>
            <div class="card-foot">
                <span class="card-title"><span class="card-title-text" title="Rename (R)">${esc(baseName)}</span><span class="card-ext">${esc(ext)}</span></span>
            </div>
        </div>
    `;

    // Re-measure once the thumbnail settles. A broken one draws at a different height than
    // the shape reserved for it, so it needs this as much as one that loads.
    const remeasure = () => remeasureSoon(card.closest('.image-group') || card);
    const thumb = card.querySelector('img');
    holdThumbnail(img.thumbnail_url);
    thumb.addEventListener('load', remeasure);
    thumb.addEventListener('error', remeasure);
    // A thumbnail still on its way fades in instead of popping onto its grey box; one in memory shows at once
    if (!thumb.complete) {
        card.classList.add('arriving');
        const show = () => card.classList.remove('arriving');
        thumb.addEventListener('load', show, { once: true });
        thumb.addEventListener('error', show, { once: true });
    }
    card.addEventListener('click', (e) => handleCardClick(e, img, card));
    return card;
}

function createGroupContainer(groupId, members, firstIndex) {
    const groupEl = document.createElement('div');
    groupEl.className = 'image-group';
    groupEl.dataset.groupId = groupId;

    const header = document.createElement('div');
    header.className = 'image-group-header';
    header.innerHTML = `
        <span class="image-group-badge">${icon('grid')}<strong>${formatCount(members.length, 'file')}</strong></span>
        <button class="link-btn image-group-ungroup" type="button" title="Keep the files, drop the group">Ungroup</button>
    `;
    header.querySelector('.image-group-ungroup').addEventListener('click', async (e) => {
        e.stopPropagation();
        const btn = e.currentTarget;
        if (btn.disabled) return;
        btn.disabled = true;
        try {
            await api.delete(`/api/groups/${encodeURIComponent(groupEl.dataset.groupId)}`);
            showToast('Group removed');
            await reloadDataPreservingScroll();
        } catch {
            btn.disabled = false;
        }
    });
    groupEl.appendChild(header);

    const innerGrid = document.createElement('div');
    innerGrid.className = 'image-group-grid';
    members.forEach((img, i) => innerGrid.appendChild(createImageCard(img, firstIndex + i)));
    groupEl.appendChild(innerGrid);
    return groupEl;
}

/** Give a block its element, placed where layoutBlocks() put it. */
function createBlock(block) {
    const { files, first } = block;
    block.el = files.length > 1 ? createGroupContainer(State.filenameToGroup[files[0].filename], files, first) : createImageCard(files[0], first);
    block.el.block = block;
    placeElement(block);
    return block.el;
}

function placeElement({ el, col, top }) {
    el.style.gridColumn = `${col + 1} / span 1`; // an absolutely placed item's auto end would be the grid's edge
    el.style.top = `${top}px`;
}

/** Draw the blocks whose height is not known yet and measure them, all sizes read before any is stored. */
function measureBlocks(fresh) {
    if (!fresh.length) return;
    fresh.forEach(block => block.el ?? createBlock(block));
    orderElements();
    const sizes = fresh.map(block => outerHeight(block.el));
    fresh.forEach((block, i) => heights.set(blockKey(block), sizes[i]));
}

/** Put the blocks' elements into the page in display order, moving only those out of place. */
function orderElements() {
    let previous = null;
    for (const { el } of blocks) {
        if (!el) continue;
        if (el !== (previous ? previous.nextElementSibling : Elements.imageGrid.firstElementChild)) {
            previous ? previous.after(el) : Elements.imageGrid.prepend(el);
        }
        previous = el;
    }
}

/**
 * Masonry: each block goes to the top of the shortest column, the leftmost of equals. Its place
 * depends only on the blocks before it, and tops never decrease along the list.
 */
function layoutBlocks() {
    const grid = Elements.imageGrid;
    const columns = Math.max(1, window.getComputedStyle(grid).gridTemplateColumns.split(' ').length);
    const bottoms = new Array(columns).fill(0);
    for (const block of blocks) {
        block.col = bottoms.indexOf(Math.min(...bottoms));
        block.top = bottoms[block.col];
        bottoms[block.col] += Math.round(block.height); // whole pixels: the gap under a card is the gap beside it
        if (block.el) placeElement(block);
    }
    gridHeight = blocks.length ? Math.max(...bottoms) : 0;
    grid.style.height = blocks.length ? `${gridHeight}px` : '';
}

/**
 * Put the blocks within KEEP_PX of the window, or of the keyboard-focused card (arrow keys can
 * outrun the smooth scroll to it), into the page in display order, and take the others out.
 * While a card is dragged nothing is taken out, and neither is a block holding focus.
 */
function updateWindow() {
    if (!blocks.length) return;
    const grid = Elements.imageGrid;
    const gridTop = grid.getBoundingClientRect().top;
    const spans = [[-gridTop - KEEP_PX, -gridTop + window.innerHeight + KEEP_PX]];
    const index = State.cardFocusActive ? State.focusedCardIndex : -1;
    const focused = blocks.find(block => block.first <= index && index < block.first + block.files.length);
    if (focused) spans.push([focused.top - KEEP_PX, focused.top + focused.height + KEEP_PX]);
    const keepAll = document.body.classList.contains('is-reordering');
    let previous = null;
    let added = false;
    for (const block of blocks) {
        if (spans.some(([from, to]) => block.top < to && block.top + block.height > from)) {
            if (!block.el) {
                createBlock(block);
                previous ? previous.after(block.el) : grid.prepend(block.el);
                added = true;
            }
        } else if (block.el && !keepAll && !block.el.contains(document.activeElement)) {
            block.el.remove();
            block.el = null;
        }
        if (block.el) previous = block.el;
    }
    if (added) llmQueueUpdateUI();
}

let windowFrame = 0;
function updateWindowSoon() {
    if (!windowFrame) windowFrame = requestAnimationFrame(() => { windowFrame = 0; updateWindow(); });
}

// Blocks whose thumbnails settled, measured together before the next frame. A thumbnail without
// a known size (some videos) changes its card's height when it arrives.
const settled = new Set();
function remeasureSoon(el) {
    if (!settled.size) requestAnimationFrame(() => {
        const drawn = [...settled].filter(el => el.block?.el === el);
        settled.clear();
        const sizes = drawn.map(outerHeight);
        const changed = drawn.filter((el, i) => sizes[i] && sizes[i] !== el.block.height);
        drawn.forEach((el, i) => {
            if (!sizes[i]) return;
            el.block.height = sizes[i];
            heights.set(blockKey(el.block), sizes[i]);
        });
        if (changed.length) { layoutBlocks(); updateWindow(); }
    });
    settled.add(el);
}

/**
 * Lay the gallery out again when its columns change size: every height is measured again. The cards
 * in the page are measured where they are, not drawn again, so their pictures stay on screen; the
 * blocks out of the page are drawn only to be measured.
 */
export function resizeAllMasonryItems() {
    const tracks = window.getComputedStyle(Elements.imageGrid).gridTemplateColumns;
    if (tracks === columnTracks) return;
    const prevColWidth = parseFloat(columnTracks) || 0;
    columnTracks = tracks;
    const nextColWidth = parseFloat(tracks) || 0;
    heights.clear();
    if (!blocks.length) return;
    // Measure mounted blocks in column 0; estimate unmounted blocks by aspect ratio / column scale
    // so resizing a deep gallery doesn't mount and decode thousands of off-screen thumbnails.
    const mounted = blocks.filter(block => block.el);
    mounted.forEach(block => { block.col = 0; placeElement(block); });
    const sizes = mounted.map(block => outerHeight(block.el));
    const sampleGap = mounted.find(b => b.files.length === 1)?.el
        ? (parseFloat(window.getComputedStyle(mounted.find(b => b.files.length === 1).el).marginBottom) || 0)
        : 12;
    mounted.forEach((block, i) => {
        block.height = sizes[i];
        heights.set(blockKey(block), sizes[i]);
    });
    const ratio = prevColWidth > 0 && nextColWidth > 0 ? nextColWidth / prevColWidth : 1;
    for (const block of blocks) {
        if (block.el) continue;
        const [img] = block.files;
        if (block.files.length === 1 && img.width && img.height && nextColWidth > 0) {
            block.height = nextColWidth * (img.height / img.width) + sampleGap;
        } else if (block.height) {
            block.height *= ratio;
        }
    }
    layoutBlocks();
    updateWindow();
}

/** Number each drawn card by its place in the blocks, which is its place in State.filteredImages. */
function renumberCards() {
    let first = 0;
    for (const block of blocks) {
        block.first = first;
        if (block.el) cardsOf(block.el).forEach((card, i) => { card.dataset.idx = first + i; });
        first += block.files.length;
    }
}

/** After reorder.js moved drawn blocks in the page, give them that order in the layout too. */
export function syncGridOrder() {
    const order = [...Elements.imageGrid.children].map(el => el.block).filter(Boolean);
    let i = 0;
    blocks = blocks.map(block => block.el ? order[i++] : block);
    renumberCards();
    layoutBlocks();
}

/**
 * The names of every file the blocks hold, in the order the user dragged them into (a group's
 * members in the order its drawn cards now have), with the drawn cards renumbered to match.
 */
export function drawnOrder() {
    for (const block of blocks) {
        if (block.el && block.files.length > 1) block.files = cardsOf(block.el).map(card => State.imagesByFilename.get(card.dataset.filename));
    }
    renumberCards();
    return blocks.flatMap(block => block.files.map(img => img.filename));
}

function hasActiveFilters() {
    return State.activeTags.size > 0 || State.excludeTags.size > 0 || State.nameTerms.size > 0 || State.showFavoritesOnly || State.showUntaggedOnly;
}

/** The count in the All tab: the library's size, or how many files a search leaves of it. */
export function renderLibraryCount() {
    const el = Elements.libraryCount;
    if (!el) return;
    const total = State.images.length;
    const searching = State.activeTags.size > 0 || State.excludeTags.size > 0 || State.nameTerms.size > 0;
    el.textContent = searching ? `${State.filteredImages.length} of ${total}` : `${total}`;
}

function renderEmptyState() {
    let title = 'No files yet';
    let detail = 'Upload images or videos, or copy them into the library folder, to start organizing.';
    const showUploadCta = State.images.length === 0 && !hasActiveFilters();
    const showClearCta = State.images.length > 0 && hasActiveFilters();
    if (State.activeTags.size > 0 || State.excludeTags.size > 0 || State.nameTerms.size > 0) {
        const parts = [];
        if (State.activeTags.size > 0) parts.push([...State.activeTags].map(t => `“${esc(t)}”`).join(' and '));
        if (State.excludeTags.size > 0) parts.push([...State.excludeTags].map(t => `not “${esc(t)}”`).join(', '));
        if (State.nameTerms.size > 0) parts.push([...State.nameTerms].map(t => `name “${esc(t)}”`).join(', '));
        title = `No files match ${parts.join(', ')}`;
        detail = 'Remove a filter or try a different tag.';
    } else if (State.showFavoritesOnly && State.showUntaggedOnly && State.images.some(img => img.is_favorite)) {
        title = 'No untagged favorites';
        detail = 'Every favorite has tags. Turn off Untagged to see them.';
    } else if (State.showFavoritesOnly) {
        title = 'No favorites yet';
        detail = 'Star a file to collect it here.';
    } else if (State.showUntaggedOnly) {
        title = 'Every file has tags';
        detail = 'Files show up here again when one has no tags.';
    } else if (State.images.length > 0) {
        title = 'No files to show';
        detail = 'Turn off the filters above to see your library.';
    }
    Elements.imageGrid.innerHTML = `
        <div class="empty-state">
            <div class="empty-state-panel">
                <p>${title}</p>
                <span>${detail}</span>
                ${showUploadCta ? `<button type="button" class="cc-btn cc-btn--primary" id="emptyUploadBtn">${icon('upload')}Upload files</button>` : ''}
                ${showClearCta ? '<button type="button" class="cc-btn cc-btn--ghost" id="emptyClearBtn">Clear filters</button>' : ''}
            </div>
        </div>
    `;
    document.getElementById('emptyUploadBtn')?.addEventListener('click', () => Elements.imageInput.click());
    document.getElementById('emptyClearBtn')?.addEventListener('click', clearAllFilters);
}

// Draws the next batch once the end of the grid is within PRELOAD_PX of the bottom of the window
const gridEndObserver = new IntersectionObserver(
    (entries) => { if (entries.at(-1).isIntersecting) renderNextBatch(); },
    { rootMargin: `0px 0px ${PRELOAD_PX}px 0px` }
);

/**
 * New blocks for State.filteredImages from `start` to `end`, and the index after them: a group is
 * always taken whole, so `end` moves past one it would cut.
 */
function blocksFor(start, end) {
    const files = State.filteredImages;
    const groupOf = (i) => State.filenameToGroup[files[i].filename];
    end = Math.min(end, files.length);
    while (end < files.length && groupOf(end) && groupOf(end) === groupOf(end - 1)) end++;

    // applyFilters keeps each group's visible members next to each other, so a run of
    // two or more cards from the same group becomes one group block
    const added = [];
    for (let i = start; i < end;) {
        const gid = groupOf(i);
        let next = i + 1;
        while (gid && next < end && groupOf(next) === gid) next++;
        added.push({ files: files.slice(i, next), first: i, height: 0, col: 0, top: 0, el: null });
        i = next;
    }
    return [added, end];
}

/**
 * Draw the next BATCH of State.filteredImages at the end of the grid. A group is always drawn
 * whole, so a batch that would end inside one takes the rest of it along.
 */
function renderNextBatch() {
    if (renderedCount >= State.filteredImages.length) return;
    const [added, end] = blocksFor(renderedCount, renderedCount + BATCH);
    renderedCount = end;
    // Load the next two batches' thumbnails now, so they are at hand when their cards are drawn
    State.filteredImages.slice(end, end + 2 * BATCH).forEach(img => holdThumbnail(img.thumbnail_url));
    blocks.push(...added);
    measureBlocks(added.filter(block => !heights.has(blockKey(block))));
    added.forEach(block => { block.height = heights.get(blockKey(block)); });
    layoutBlocks();
    updateWindow();
    // observe() reports the end's position right away, so a batch that leaves it in reach brings the next
    gridEndObserver.unobserve(Elements.gridEnd);
    gridEndObserver.observe(Elements.gridEnd);
}

/** Render batches until `index` has a layout block, then return that block (or null). */
export function ensureRendered(index) {
    const files = State.filteredImages;
    if (index < 0 || index >= files.length) return null;
    while (renderedCount <= index && renderedCount < files.length) renderNextBatch();
    return blocks.find(block => block.first <= index && index < block.first + block.files.length) || null;
}

/** Ensure `index` is rendered, scroll its card into view if off-screen, and mount it in the DOM now. */
export function scrollToIndex(index) {
    const block = ensureRendered(index);
    if (!block) return null;
    const gridDocTop = Elements.imageGrid.getBoundingClientRect().top + window.scrollY;
    const blockTop = gridDocTop + block.top;
    const blockBottom = blockTop + block.height;
    const inView = blockTop >= window.scrollY + 80 && blockBottom <= window.scrollY + window.innerHeight - 24;
    if (!inView) {
        const offset = Math.max(80, (window.innerHeight - block.height) / 2);
        window.scrollTo(0, Math.max(0, Math.round(blockTop - offset)));
    }
    updateWindow();
    return block;
}

/**
 * Bring the blocks up to date without rebuilding them: a block holding the same files as before
 * (loadData() keeps each file's object) keeps its element, so its picture stays on screen, and only
 * new blocks are drawn. Kept cards get the favorite and picture (Replace) they have now. Returns
 * false when no file drawn before is still shown, and the grid is drawn from scratch.
 */
function updateInPlace() {
    const files = State.filteredImages;
    const drawn = new Set(blocks.flatMap(block => block.files));
    // Files can come in ahead of those drawn, but measuring every block up to a file far down would be slow
    const end = Math.min(files.findLastIndex(img => drawn.has(img)) + 1, renderedCount + BATCH);
    if (!end) return false;

    const byFirstFile = new Map(blocks.map(block => [block.files[0], block]));
    const kept = new Set();
    const [next, nextEnd] = blocksFor(0, end);
    const before = blocks;
    blocks = next.map(block => {
        const old = byFirstFile.get(block.files[0]);
        if (!old || old.files.length !== block.files.length || old.files.some((img, i) => img !== block.files[i])) return block;
        kept.add(old);
        return old;
    });
    before.forEach(block => {
        if (!kept.has(block)) {
            block.el?.remove();
            block.el = null;
        }
    });
    renderedCount = nextEnd;
    renumberCards();
    for (const block of blocks) {
        if (!block.el) continue;
        if (block.files.length > 1) {
            block.el.dataset.groupId = State.filenameToGroup[block.files[0].filename] || '';
        }
        cardsOf(block.el).forEach((card, i) => {
            const img = block.files[i];
            card.classList.toggle('is-fav', !!img.is_favorite);
            card.classList.toggle('selected', State.selectedImages.has(img.filename));
            card.querySelector('.star-btn').setAttribute('aria-pressed', img.is_favorite ? 'true' : 'false');
            const media = card.querySelector('.card-media');
            const playBadge = media.querySelector('.card-play');
            const video = isVideo(img.filename);
            if (video && !playBadge) {
                const span = document.createElement('span');
                span.className = 'card-play';
                span.innerHTML = `${icon('play', 'i')}${esc(getExtension(img.filename).slice(1).toUpperCase())}`;
                media.querySelector('img').after(span);
            } else if (!video && playBadge) {
                playBadge.remove();
            }
            const thumb = media.querySelector('img');
            if (thumb.getAttribute('src') === img.thumbnail_url) return;
            thumb.src = img.thumbnail_url;
            holdThumbnail(img.thumbnail_url);
            if (img.width && img.height) Object.assign(thumb, { width: img.width, height: img.height });
            else { thumb.removeAttribute('width'); thumb.removeAttribute('height'); }
        });
    }
    const added = blocks.filter(block => !kept.has(block));
    measureBlocks(added.filter(block => !heights.has(blockKey(block))));
    added.forEach(block => { block.height = heights.get(blockKey(block)); });
    orderElements();
    layoutBlocks();
    updateWindow();
    return true;
}

/** Draw State.filteredImages. `previous` is what the grid was drawn from, to find the focused card in. */
export function renderImageGrid(previous = []) {
    // The redraw has to reach down to where the page is scrolled, or the scroll would be clamped
    const reach = window.scrollY + window.innerHeight + PRELOAD_PX;
    // Remember the keyboard-focused card so the rebuilt grid can focus it again
    const prevFocus = State.cardFocusActive
        ? { filename: (previous.length ? previous : State.filteredImages)[State.focusedCardIndex]?.filename, index: State.keepFocusPosition ? State.focusedCardIndex : -1 }
        : null;
    State.keepFocusPosition = false;
    State.focusedCardIndex = -1;
    renderLibraryCount();
    const grid = Elements.imageGrid;
    if (!updateInPlace()) {
        // Keep the page as tall as it was while the blocks come back, so the scroll position, which
        // decides which blocks go into the page, stays where it is
        grid.style.minHeight = grid.style.height;
        grid.innerHTML = '';
        blocks = [];
        renderedCount = 0;
        layoutBlocks();
        if (!State.filteredImages.length) {
            grid.style.minHeight = '';
            renderEmptyState();
            if (prevFocus) clearCardFocus();
            return;
        }
        renderNextBatch();
    }
    while (renderedCount < State.filteredImages.length
        && grid.getBoundingClientRect().top + window.scrollY + gridHeight < reach) renderNextBatch();
    grid.style.minHeight = '';
    updateWindow();

    if (prevFocus) restoreCardFocus(prevFocus.filename, prevFocus.index);
}

async function handleCardClick(e, img, card) {
    if (e.target.closest('.inline-rename-input')) return;
    const idx = Number(card.dataset.idx); // read now: dragging a card to a new place renumbers them
    // A clicked button keeps focus, and the next key press (an arrow key, say) would make
    // :focus-visible match it and bring the card's buttons back with the pointer elsewhere.
    // Keyboard activations (detail 0) keep focus so Tab carries on from there.
    if (e.detail) e.target.closest('.card-action-btn')?.blur();
    if (State.selectionMode) {
        // Only toggle the selection
        e.preventDefault();
        toggleImageSelection(img.filename, card);
        return;
    }

    if (e.target.closest('.star-btn')) {
        const isFav = await toggleFavorite(img.filename);
        updateLocalState(img.filename, { is_favorite: isFav });
        return;
    }

    const titleText = e.target.closest('.card-title-text');
    if (titleText) {
        startInlineRename(img, titleText, card);
        return;
    }

    if (e.target.closest('.tag-btn')) { openGalleryTagFlyup(img); return; }
    if (!e.target.closest('.card-action-btn')) openLightbox(idx);
}

/**
 * Open the card menu for `card`: a copy of its picture stays lit over the dimmed page, and the
 * list sits 8px under it, or above it when there is no room below, in line with its outer edge.
 */
export function openCardMenu(card) {
    const img = State.imagesByFilename.get(card.dataset.filename);
    if (!img) return;
    const menu = Elements.cardMenu;
    const [held, list] = menu.children;
    const picture = card.getBoundingClientRect(); // the card, since the picture in it shrinks while pressed
    heldCard = card;
    held.src = card.querySelector('img').src;
    Object.assign(held.style, { left: `${picture.left}px`, top: `${picture.top}px`, width: `${picture.width}px`, height: `${picture.height}px` });
    list.querySelector('[data-action="favorite"]').setAttribute('aria-pressed', img.is_favorite ? 'true' : 'false');
    Object.assign(list.querySelector('a'), { href: img.url, download: getDisplayFilename(img.filename) });
    list.querySelector('[data-action="copy"]').hidden = isVideo(img.filename);
    menu.showPopover();

    // The menu's padding is the room a phone's notch and home bar take
    const { paddingTop, paddingBottom } = getComputedStyle(menu);
    const ceiling = parseFloat(paddingTop) + 8;
    const floor = innerHeight - parseFloat(paddingBottom) - 8;
    const below = Math.round(picture.bottom) + 8;
    const above = Math.round(picture.top) - 8 - list.offsetHeight;
    const fitsBelow = below + list.offsetHeight <= floor;
    const onLeft = picture.left + picture.width / 2 < innerWidth / 2;
    const left = onLeft ? Math.round(picture.left) : Math.round(picture.right) - list.offsetWidth;
    list.style.left = `${Math.max(12, Math.min(left, innerWidth - 12 - list.offsetWidth))}px`; // inside the page's 12px margins
    // With no room either side of a tall picture, the list lies over its lower part
    list.style.top = `${fitsBelow ? below : above >= ceiling ? above : floor - list.offsetHeight}px`;
    list.style.transformOrigin = `${onLeft ? 'left' : 'right'} ${fitsBelow ? 'top' : 'bottom'}`; // it grows out of the corner by the picture
}

/** The file at `url` as a PNG, the one picture type every browser's clipboard takes, at full size */
async function pngBlob(url) {
    const original = await (await fetch(url)).blob();
    if (original.type === 'image/png') return original;
    const bitmap = await createImageBitmap(original);
    const canvas = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close();
    // A canvas past the browser's size limit (about 16.7 million pixels on iPhones) gives no PNG
    return new Promise((resolve, reject) => canvas.toBlob((png) => (png ? resolve(png) : reject(new Error('the picture is too large'))), 'image/png'));
}

const cardMenuActions = {
    favorite: async (img) => updateLocalState(img.filename, { is_favorite: await toggleFavorite(img.filename) }),
    tags: openGalleryTagFlyup,
    select: (img, card) => {
        if (!State.selectionMode) toggleSelectionMode();
        toggleImageSelection(img.filename, card?.isConnected ? card : null);
    },
    // Safari takes the write only within the tap, so it starts now and the PNG follows as a promise
    copy: async (img) => {
        try {
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob(img.url) })]);
            showToast('Copied');
        } catch (err) {
            showError(`Couldn't copy: ${err.message}`);
        }
    },
    replace: (img) => pickReplacement(img.filename),
    trash: (img) => deleteImage(State.filteredImages.indexOf(img)),
    settings: () => toggleShortcutsModal(),
};

export function initGrid() {
    // Release decoded thumbnails when backgrounded to avoid mobile memory pressure
    document.addEventListener('visibilitychange', () => { if (document.hidden) clearThumbnailPool(); });

    // A tap anywhere closes the card menu; one on a row also does what the row says (Save is a link)
    Elements.cardMenu.addEventListener('click', (e) => {
        const card = heldCard;
        heldCard = null;
        Elements.cardMenu.hidePopover();
        const action = cardMenuActions[e.target.closest('[data-action]')?.dataset.action];
        const img = card ? State.imagesByFilename.get(card.dataset.filename) : null;
        if (action && img) Promise.resolve(action(img, card)).catch(() => {});
    });
    Elements.cardMenu.addEventListener('toggle', (e) => {
        if (e.newState === 'closed') heldCard = null;
    });
    // A finger held on the menu would open the browser's own menu for the picture or the link
    Elements.cardMenu.addEventListener('contextmenu', (e) => e.preventDefault());

    // Pre-warm a card's lightbox image while the pointer is pressing down (~80-150 ms head start)
    Elements.imageGrid.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || State.selectionMode || e.target.closest('button, a, input')) return;
        const card = e.target.closest('.image-card');
        if (card) warmImage(State.imagesByFilename.get(card.dataset.filename));
    });

    // A card's buttons show for keyboard focus on one of them. This class does what
    // :has(.card-action-btn:focus-visible) did, which slowed every redraw down.
    Elements.imageGrid.addEventListener('focusin', (e) => {
        e.target.closest('.card-actions')?.classList.toggle('shown', e.target.matches(':focus-visible'));
    });
    Elements.imageGrid.addEventListener('focusout', (e) => e.target.closest('.card-actions')?.classList.remove('shown'));

    // Lay the blocks out again whenever the grid's width changes, and follow the window with them
    new ResizeObserver(resizeAllMasonryItems).observe(Elements.imageGrid);
    window.addEventListener('scroll', updateWindowSoon, { passive: true });
    // style.css fades the cards under the header only once there are cards under it
    window.addEventListener('scroll', () => document.documentElement.classList.toggle('scrolled', scrollY > 0), { passive: true });
    // Safari moves hover onto each card the page scrolls under a still pointer, fading its buttons in and
    // out on every one; style.css turns the cards' pointer events off until the scroll has paused
    let scrollPause = 0;
    window.addEventListener('scroll', () => {
        if (document.body.classList.contains('is-reordering')) return; // a drag scrolls the page and needs the cards
        Elements.imageGrid.classList.add('scrolling');
        clearTimeout(scrollPause);
        scrollPause = setTimeout(() => Elements.imageGrid.classList.remove('scrolling'), 150);
    }, { passive: true });
    document.getElementById('toTopBtn').addEventListener('click', () => {
        scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    });
    window.addEventListener('resize', updateWindowSoon);
}
