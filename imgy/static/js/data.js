/** Loads images and tags from the server and applies the active filters. */
import { CONFIG } from './config.js';
import { getCurrentLightboxImage, incrementTagCount, State } from './state.js';
import { Elements } from './dom.js';
import { nameContains } from './utils.js';
import { hideLoading, showError, showLoading, showToast } from './ui.js';
import { api } from './api.js';
import { renderImageGrid } from './grid.js';
import { updateSelectionBar } from './selection.js';
import { renderFilterBarTags } from './filters.js';
import { syncBulkFlyupSelection } from './flyup.js';
import { closeLightbox, updateLightboxContent } from './lightbox.js';
import { saveSetting } from './settings.js';
import { setTrashCount } from './trash.js';

export async function reloadDataPreservingScroll() {
    const scrollY = window.scrollY;
    await loadData();
    window.scrollTo(0, scrollY);
}

let loadDataController = null;
let loadDataExplicit = false;
let lastListing = '';

export function abortLoadData() {
    const controller = loadDataController;
    loadDataController = null;
    loadDataExplicit = false;
    if (controller) controller.abort();
}

/**
 * Fetch the library and draw it. `ready` is an optional promise to wait for before drawing.
 * With `onlyIfChanged`, an answer equal to the last one draws nothing, so a reload nobody
 * asked for leaves a rename in progress, or an open tag editor, alone.
 */
export async function loadData(ready, { onlyIfChanged = false } = {}) {
    // Don't let an opportunistic background check (focus/visibilitychange) abort an explicit reload
    if (onlyIfChanged && loadDataController && loadDataExplicit) return;
    if (loadDataController) loadDataController.abort();
    const controller = new AbortController();
    loadDataController = controller;
    loadDataExplicit = !onlyIfChanged;

    const timeoutId = setTimeout(() => controller.abort(), CONFIG.LOAD_DATA_TIMEOUT_MS);

    // A check nobody asked for (the window coming back to the front) shows no notice
    if (!onlyIfChanged) showLoading();
    try {
        const [imagesTagged, tagsTagged] = await Promise.all([
            api.getTagged('/api/images', { signal: controller.signal }),
            api.getTagged('/api/tags', { signal: controller.signal })
        ]);
        // If this call was superseded, discard stale results
        await ready;
        if (controller.signal.aborted) return;
        // The server's ETags name both answers: comparing the 4 MB listing itself took 20 to 95 ms
        const listing = imagesTagged.etag && tagsTagged.etag ? `${imagesTagged.etag} ${tagsTagged.etag}` : null;
        const unchanged = listing !== null && listing === lastListing;
        lastListing = listing;
        if (onlyIfChanged && unchanged) return;
        const imagesResp = imagesTagged.data;
        const tags = tagsTagged.data;
        const { groups } = imagesResp;
        // A file loaded again keeps its object, updated, so the grid can tell its card is still there
        const images = imagesResp.images.map(img => Object.assign(State.imagesByFilename.get(img.filename) ?? img, img));
        const lightboxOpen = Elements.lightbox.classList.contains('active');
        setTrashCount(imagesResp.trash_count);
        State.filenameToGroup = {};
        State.groupSizes = {};
        for (const [gid, members] of Object.entries(groups)) {
            State.groupSizes[gid] = members.length;
            for (const fn of members) State.filenameToGroup[fn] = gid;
        }
        State.images = images;
        State.imagesByFilename = new Map(images.map(img => [img.filename, img]));
        State.allTags = tags;
        State.tagCounts = {};
        images.forEach(img => img.tags?.forEach(t => {
            incrementTagCount(t);
        }));
        applyFilters();
        // Close the viewer if the filtered list is now empty; otherwise refresh it for metadata/file changes
        if (lightboxOpen) {
            if (!State.filteredImages.length) closeLightbox();
            else updateLightboxContent();
        }

        renderFilterBarTags();
    } catch (err) {
        if (err.name === 'AbortError') {
            // Distinguish timeout from superseded-by-newer-call or beforeunload
            if (loadDataController === controller) {
                showError('Loading timed out — try refreshing the page.');
            }
            return;
        }
        throw err;
    } finally {
        clearTimeout(timeoutId);
        if (loadDataController === controller) {
            loadDataController = null;
            loadDataExplicit = false;
        }
        if (!onlyIfChanged) hideLoading();
    }
}

/**
 * Sort newest first, or by the custom order when that is on (files without a place yet, such
 * as new uploads, come first). Then pull each group's members up to its first member so the
 * group sits in one block. The grid, the lightbox, and keyboard navigation all follow this order.
 */
function sortForDisplay(images) {
    const custom = State.settings.galleryOrder === 'custom';
    images.sort((a, b) => (custom ? (a.position ?? -1) - (b.position ?? -1) : 0) || b.modified - a.modified);
    const blocks = [];
    const groupBlocks = {};
    for (const img of images) {
        const gid = State.filenameToGroup[img.filename];
        if (!gid) { blocks.push([img]); continue; }
        if (!groupBlocks[gid]) { groupBlocks[gid] = []; blocks.push(groupBlocks[gid]); }
        groupBlocks[gid].push(img);
    }
    return blocks.flat();
}

/**
 * Keep the order the user dragged files into, and switch the gallery to it. `shown` is every
 * file the grid has drawn, in its new order; the others (hidden by a filter, or not drawn yet)
 * keep their places, and the drawn ones refill the places they held. The grid already shows
 * this order, so nothing is redrawn.
 */
let reorderChain = Promise.resolve();

export function saveImageOrder(shown) {
    const order = sortForDisplay(State.images.slice()).map(img => img.filename);
    const visible = new Set(shown);
    const places = order.flatMap((filename, i) => visible.has(filename) ? [i] : []);
    places.forEach((place, i) => { order[place] = shown[i]; });
    order.forEach((filename, i) => { State.imagesByFilename.get(filename).position = i; });
    State.filteredImages = [...shown.map(filename => State.imagesByFilename.get(filename)), ...State.filteredImages.slice(shown.length)];
    if (State.settings.galleryOrder !== 'custom') {
        saveSetting('galleryOrder', 'custom');
        showToast('Gallery order is now Custom. Change it in Settings › Appearance.');
    }
    // Serialize reorder POSTs so rapid drags cannot land out of order on the server
    reorderChain = reorderChain.then(async () => {
        try {
            await api.post('/api/images/reorder', { filenames: order });
        } catch {
            await reloadDataPreservingScroll(); // the error banner says what failed; show what the server kept
        }
    });
    return reorderChain;
}

export function applyFilters() {
    const scrollY = window.scrollY;
    const inLightbox = Elements.lightbox.classList.contains('active');
    const pinnedFilename = inLightbox ? State.filteredImages[State.currentImageIndex]?.filename : null;

    const activeTags = [...State.activeTags];
    const excludeTags = [...State.excludeTags];
    const nameTerms = [...State.nameTerms];
    const filtered = State.images.filter(img => {
        // Keep the pinned lightbox image in the list even if it no longer matches filters
        if (pinnedFilename && img.filename === pinnedFilename) return true;
        if (State.showUntaggedOnly && img.tags?.length) return false;
        if (State.showFavoritesOnly && !img.is_favorite) return false;
        if (activeTags.length && !activeTags.every(t => img.tags?.includes(t))) return false;
        if (excludeTags.length && excludeTags.some(t => img.tags?.includes(t))) return false;
        if (nameTerms.length && !nameTerms.every(t => nameContains(img.filename, t))) return false;
        return true;
    });
    const previous = State.filteredImages;
    State.filteredImages = sortForDisplay(filtered);

    // Restore lightbox index to the pinned image
    if (pinnedFilename) {
        const newIdx = State.filteredImages.findIndex(i => i.filename === pinnedFilename);
        if (newIdx >= 0) State.currentImageIndex = newIdx;
        else State.currentImageIndex = Math.min(State.currentImageIndex, Math.max(0, State.filteredImages.length - 1));
    }

    // Prune selections that are no longer visible
    if (State.selectedImages.size > 0) {
        const visibleSet = new Set(State.filteredImages.map(i => i.filename));
        let pruned = false;
        for (const fn of State.selectedImages) {
            if (!visibleSet.has(fn)) {
                State.selectedImages.delete(fn);
                pruned = true;
            }
        }
        updateSelectionBar();
        if (pruned) syncBulkFlyupSelection();
    }

    renderImageGrid(previous);
    window.scrollTo(0, scrollY);
}
