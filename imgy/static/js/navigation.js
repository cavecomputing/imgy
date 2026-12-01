/** Arrow-key focus movement between gallery cards, including into and out of groups. */
import { State } from './state.js';
import { Elements } from './dom.js';
import { CONFIG } from './config.js';
import { deleteImage } from './actions.js';
import { ensureRendered, scrollToIndex } from './grid.js';

let scrolledAt = 0; // when focusCard last started scrolling a card into view

/** The card nearest the top of the window, or null when none is drawn. */
function findNearestVisibleCard() {
    let best = null, bestDist = Infinity;
    for (const card of Elements.imageGrid.querySelectorAll('.image-card')) {
        const rect = card.getBoundingClientRect();
        if (rect.bottom < 0) continue;
        const dist = Math.abs(rect.top) + Math.abs(rect.left);
        if (dist < bestDist) { bestDist = dist; best = card; }
    }
    return best;
}

/**
 * Focus the file at `index` in State.filteredImages. State.focusedCardIndex keeps that index, not
 * a card: the grid takes cards far from the window out of the page and draws them again later.
 */
function focusIndex(index, { scroll = true } = {}) {
    clearCardFocus();
    State.focusedCardIndex = index;
    const card = getFocusedCard();
    if (!card) return;
    State.cardFocusActive = true;
    card.classList.add('keyboard-focused');
    if (scroll) {
        card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        scrolledAt = performance.now();
    }
}

function focusCard(card) {
    if (card) focusIndex(Number(card.dataset.idx));
}

/**
 * After a re-render, focus the card showing `filename`. If that file is gone, focus the card now
 * at `fallbackIndex` (used after deleting the focused card), or clear focus when it is -1.
 */
export function restoreCardFocus(filename, fallbackIndex = -1) {
    const files = State.filteredImages;
    const match = files.findIndex(img => img.filename === filename);
    if (match !== -1) focusIndex(match, { scroll: false });
    else if (fallbackIndex >= 0 && files.length) focusIndex(Math.min(fallbackIndex, files.length - 1));
    else clearCardFocus();
}

export function clearCardFocus() {
    State.focusedCardIndex = -1;
    State.cardFocusActive = false;
    Elements.imageGrid.querySelectorAll('.keyboard-focused').forEach(c => c.classList.remove('keyboard-focused'));
}

/** The focused file's card, or null when it isn't drawn. */
export function getFocusedCard() {
    if (State.focusedCardIndex < 0) return null;
    return Elements.imageGrid.querySelector(`.image-card[data-idx="${State.focusedCardIndex}"]:not(.drag-ghost)`);
}

export function getFocusedFilteredIndex() {
    return State.focusedCardIndex < State.filteredImages.length ? State.focusedCardIndex : -1;
}

export function getFocusedImage() {
    const idx = getFocusedFilteredIndex();
    return idx >= 0 ? State.filteredImages[idx] : null;
}

const EPSILON = 1;
const ALIGN_TOLERANCE = 4; // subpixel tolerance for cards in the same row or blocks in the same column

function getRectMetrics(el) {
    const rect = el.getBoundingClientRect();
    return {
        el,
        rect,
        centerX: rect.left + rect.width / 2,
        centerY: rect.top + rect.height / 2
    };
}

function getAxisOverlap(a, b, axis) {
    if (axis === 'x') return Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    return Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
}

/** Distance from `point` to the interval `[min, max]`, or 0 when `point` lies inside it. */
function pointToInterval(point, min, max) {
    return Math.max(0, min - point, point - max);
}

function measuredElements(scope, selector, excludeEl = null) {
    const result = [];
    for (const el of scope.querySelectorAll(selector)) {
        if (el === excludeEl) continue;
        const m = getRectMetrics(el);
        if (m.rect.width === 0 || m.rect.height === 0) continue;
        result.push(m);
    }
    return result;
}

/** Next card inside `group` in `direction`, or null when `direction` leaves the group. */
function findGroupInternalTarget(currentCard, group, direction) {
    const origin = getRectMetrics(currentCard);
    const candidates = measuredElements(group, '.image-card', currentCard);

    if (direction === 'left' || direction === 'right') {
        let best = null;
        let bestGap = Infinity;
        for (const c of candidates) {
            if (getAxisOverlap(origin.rect, c.rect, 'y') <= EPSILON) continue;
            const gap = direction === 'left'
                ? origin.rect.left - c.rect.right
                : c.rect.left - origin.rect.right;
            if (gap < -EPSILON) continue;
            if (gap < bestGap) {
                bestGap = gap;
                best = c.el;
            }
        }
        return best;
    }

    const inDir = [];
    for (const c of candidates) {
        const gap = direction === 'up'
            ? origin.rect.top - c.rect.bottom
            : c.rect.top - origin.rect.bottom;
        if (gap < -EPSILON) continue;
        inDir.push({ ...c, gap });
    }
    if (!inDir.length) return null;

    const minGap = Math.min(...inDir.map(c => c.gap));
    let best = null;
    let bestDx = Infinity;
    for (const c of inDir) {
        if (c.gap > minGap + ALIGN_TOLERANCE) continue;
        const dx = Math.abs(c.centerX - origin.centerX);
        if (dx < bestDx - EPSILON) {
            bestDx = dx;
            best = c.el;
        }
    }
    return best;
}

/**
 * Next top-level block (standalone card or group) in `direction`.
 * Vertical moves stay in the same masonry column; horizontal moves step into the nearest
 * column in that direction and pick the block best aligned vertically with `originCard`.
 */
function findAdjacentBlock(originBlock, originCard, direction) {
    const ob = getRectMetrics(originBlock);
    const oc = originCard === originBlock ? ob : getRectMetrics(originCard);
    const candidates = measuredElements(
        Elements.imageGrid,
        ':scope > .image-card:not(.drag-ghost), :scope > .image-group:not(.drag-ghost)',
        originBlock
    );

    if (direction === 'up' || direction === 'down') {
        let best = null;
        let bestGap = Infinity;
        for (const c of candidates) {
            if (getAxisOverlap(ob.rect, c.rect, 'x') <= EPSILON) continue;
            const gap = direction === 'up'
                ? ob.rect.top - c.rect.bottom
                : c.rect.top - ob.rect.bottom;
            if (gap < -EPSILON) continue;
            if (gap < bestGap) {
                bestGap = gap;
                best = c.el;
            }
        }
        return best;
    }

    if (direction === 'left' || direction === 'right') {
        const inDir = [];
        for (const c of candidates) {
            const colGap = direction === 'left'
                ? ob.rect.left - c.rect.right
                : c.rect.left - ob.rect.right;
            if (colGap < -EPSILON) continue;
            inDir.push({ ...c, colGap });
        }
        if (!inDir.length) return null;

        const minColGap = Math.min(...inDir.map(c => c.colGap));
        let best = null;
        let bestVGap = Infinity;
        let bestOverlap = -1;
        let bestDy = Infinity;
        for (const c of inDir) {
            if (c.colGap > minColGap + ALIGN_TOLERANCE) continue;
            const vGap = pointToInterval(oc.centerY, c.rect.top, c.rect.bottom);
            const overlap = getAxisOverlap(oc.rect, c.rect, 'y');
            const dy = Math.abs(c.centerY - oc.centerY);
            const better = vGap < bestVGap - EPSILON
                || (Math.abs(vGap - bestVGap) <= EPSILON && (
                    overlap > bestOverlap + EPSILON
                    || (Math.abs(overlap - bestOverlap) <= EPSILON && dy < bestDy - EPSILON)
                ));
            if (better) {
                best = c.el;
                bestVGap = vGap;
                bestOverlap = overlap;
                bestDy = dy;
            }
        }
        return best;
    }

    return null;
}

/** Which card inside `group` gets focus when entering from `originCard` in `direction`. */
function findGroupEntryCard(group, originCard, direction) {
    const cards = measuredElements(group, '.image-card');
    if (!cards.length) return null;
    const oc = getRectMetrics(originCard);

    if (direction === 'up' || direction === 'down') {
        const edge = direction === 'up'
            ? Math.max(...cards.map(c => c.rect.bottom))
            : Math.min(...cards.map(c => c.rect.top));
        let best = null;
        let bestDx = Infinity;
        for (const c of cards) {
            const onEdge = direction === 'up'
                ? c.rect.bottom >= edge - ALIGN_TOLERANCE
                : c.rect.top <= edge + ALIGN_TOLERANCE;
            if (!onEdge) continue;
            const dx = Math.abs(c.centerX - oc.centerX);
            if (dx < bestDx - EPSILON) {
                bestDx = dx;
                best = c.el;
            }
        }
        return best;
    }

    let best = null;
    let bestVGap = Infinity;
    let bestDy = Infinity;
    let bestX = direction === 'left' ? -Infinity : Infinity;
    for (const c of cards) {
        const vGap = pointToInterval(oc.centerY, c.rect.top, c.rect.bottom);
        const dy = Math.abs(c.centerY - oc.centerY);
        const betterRow = vGap < bestVGap - EPSILON
            || (Math.abs(vGap - bestVGap) <= EPSILON && dy < bestDy - EPSILON);
        const sameRow = Math.abs(vGap - bestVGap) <= EPSILON && Math.abs(dy - bestDy) <= EPSILON;
        const closerSide = direction === 'left' ? c.centerX > bestX : c.centerX < bestX;
        if (betterRow || (sameRow && closerSide)) {
            best = c.el;
            bestVGap = vGap;
            bestDy = dy;
            bestX = c.centerX;
        }
    }
    return best;
}

export function navigateGrid(direction) {
    // If no focus or the focused card is off-screen, start from the nearest visible card
    const currentCard = getFocusedCard();
    if (!currentCard) {
        focusCard(findNearestVisibleCard());
        return;
    }
    // Unless it was focused a moment ago, and is off-screen only until the smooth scroll arrives
    const focusedRect = currentCard.getBoundingClientRect();
    const viewH = window.innerHeight;
    const scrollSettled = performance.now() - scrolledAt > CONFIG.FOCUS_SCROLL_MS;
    if (scrollSettled && (focusedRect.bottom < -100 || focusedRect.top > viewH + 100)) {
        focusCard(findNearestVisibleCard());
        return;
    }

    const group = currentCard.closest('.image-group');
    if (group) {
        const groupTarget = findGroupInternalTarget(currentCard, group, direction);
        if (groupTarget) {
            focusCard(groupTarget);
            return;
        }
    }

    if (direction === 'down' && State.focusedCardIndex >= 0 && State.filteredImages.length) {
        ensureRendered(Math.min(State.focusedCardIndex + 60, State.filteredImages.length - 1));
    }

    const target = findAdjacentBlock(group || currentCard, currentCard, direction);
    if (!target) return;
    if (target.classList.contains('image-group')) {
        const entryCard = findGroupEntryCard(target, currentCard, direction);
        if (entryCard) focusCard(entryCard);
        return;
    }
    focusCard(target);
}

/** Jump keyboard focus to the first or last file in the filtered gallery. */
export function focusGalleryEdge(edge) {
    const len = State.filteredImages.length;
    if (!len) return;
    const target = edge === 'last' ? len - 1 : 0;
    scrollToIndex(target);
    focusIndex(target, { scroll: false });
}

export function deleteSelectedOrFocusedImage() {
    if (State.selectedImages.size > 0) {
        Elements.deleteSelectedBtn.click();
        return;
    }
    if (!State.cardFocusActive) return;
    const fi = getFocusedFilteredIndex();
    if (fi >= 0) deleteImage(fi);
}
