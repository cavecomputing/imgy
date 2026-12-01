/** Global keyboard shortcuts (the in-app ? dialog lists them). */
import { State } from './state.js';
import { Elements } from './dom.js';
import { startInlineRename } from './rename.js';
import { clearCardFocus, deleteSelectedOrFocusedImage, focusGalleryEdge, getFocusedCard, getFocusedFilteredIndex, getFocusedImage, navigateGrid } from './navigation.js';
import { bulkToggleFavorites, clearSelection, toggleImageSelection, toggleSelectionMode } from './selection.js';
import { deleteImage, toggleFavorite, updateLocalState } from './actions.js';
import { closeGalleryTagFlyup, closeLightboxTagFlyup, isGalleryTagFlyupOpen, isLightboxTagFlyupOpen, openBulkTagFlyup, openGalleryTagFlyup } from './flyup.js';
import { removeLastFilter } from './filters.js';
import { closeLightbox, jumpToImage, navigateImage, openLightbox, resetZoom, toggleLightboxVideo, zoomActualPixels, zoomBy } from './lightbox.js';
import { closeShortcutsModal, toggleShortcutsModal } from './settings.js';

// h j k l act as the arrow keys
const VIM_ARROWS = { h: 'ArrowLeft', j: 'ArrowDown', k: 'ArrowUp', l: 'ArrowRight' };

export function initShortcuts() {
    document.addEventListener('keydown', async (e) => {
        const target = document.activeElement;
        if (target && (target.matches('input, textarea, select') || target.isContentEditable)) {
            if (e.key === 'Escape') target.blur();
            return;
        }
        // Leave Ctrl/Cmd/Alt combinations (Ctrl+D, Cmd+F, ...) to the browser. AltGr still
        // counts as typing, since some keyboard layouts need it for keys like / or ?
        if ((e.ctrlKey || e.metaKey || e.altKey) && !e.getModifierState('AltGraph')) return;

        const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
        const onControl = Boolean(target && target.matches('button, a, [role="button"], summary'));

        // ? and x work regardless of modal state, closing the other dialog first so dialogs don't stack
        if (e.key === '?') {
            e.preventDefault();
            if (Elements.trashModal.open) Elements.trashModal.close();
            toggleShortcutsModal('shortcuts');
            return;
        }
        if (key === 'x') {
            e.preventDefault();
            if (Elements.shortcutsModal.open) closeShortcutsModal();
            Elements.trashBtn.click();
            return;
        }

        // Check if a modal is open — if so only Escape works
        const shortcutsOpen = Elements.shortcutsModal.open;
        const trashOpen = Elements.trashModal.open;
        const galleryTagOpen = isGalleryTagFlyupOpen();
        const lightboxTagOpen = isLightboxTagFlyupOpen();
        const cardMenuOpen = Elements.cardMenu.matches(':popover-open');
        const anyModalOpen = shortcutsOpen || trashOpen || galleryTagOpen || lightboxTagOpen || cardMenuOpen;

        if (e.key === 'Escape') {
            if (cardMenuOpen) { e.preventDefault(); Elements.cardMenu.hidePopover(); return; }
            if (shortcutsOpen) { e.preventDefault(); closeShortcutsModal(); return; }
            if (trashOpen) { e.preventDefault(); Elements.trashModal.close(); return; }
            if (galleryTagOpen) { e.preventDefault(); closeGalleryTagFlyup(); return; }
            if (lightboxTagOpen) { e.preventDefault(); closeLightboxTagFlyup(); return; }
            if (Elements.lightbox.classList.contains('active')) { e.preventDefault(); closeLightbox(); return; }
            if (State.selectionMode) { clearSelection(); return; }
            if (State.cardFocusActive) { clearCardFocus(); return; }
        }

        if (e.key === '/' && !shortcutsOpen && !trashOpen && !cardMenuOpen) {
            e.preventDefault();
            closeGalleryTagFlyup();
            closeLightboxTagFlyup();
            if (Elements.lightbox.classList.contains('active')) closeLightbox();
            Elements.tagSearch.focus();
            return;
        }

        if (anyModalOpen) return;
        // Holding the key would trash one file after another
        if (e.repeat && (key === 'd' || e.key === 'Delete')) return;

        const inLightbox = Elements.lightbox.classList.contains('active');
        const arrow = VIM_ARROWS[key] ?? e.key;

        if (inLightbox) {
            if (arrow === 'ArrowLeft') { navigateImage(-1); return; }
            if (arrow === 'ArrowRight') { navigateImage(1); return; }
            if (e.key === 'Home') { e.preventDefault(); jumpToImage(0); return; }
            if (e.key === 'End') { e.preventDefault(); jumpToImage(State.filteredImages.length - 1); return; }
            if (e.key === ' ' && !onControl) { if (toggleLightboxVideo()) { e.preventDefault(); return; } }
            if (key === 'f') { e.preventDefault(); Elements.lightboxFavoriteBtn?.click(); return; }
            if (key === 't') { e.preventDefault(); Elements.lightboxTagBtn?.click(); return; }
            if (key === 'd' || e.key === 'Delete') { e.preventDefault(); deleteImage(State.currentImageIndex); return; }
            if (key === 'r') { e.preventDefault(); Elements.lightboxHeaderFilename.click(); return; }
            if (e.key === '0') { e.preventDefault(); resetZoom(); return; }
            if (e.key === '1') { e.preventDefault(); zoomActualPixels(); return; }
            if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomBy(1.35); return; }
            if (e.key === '-') { e.preventDefault(); zoomBy(1 / 1.35); return; }
        } else {
            // Gallery keyboard navigation
            if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(arrow)) {
                e.preventDefault();
                const dir = arrow.replace('Arrow', '').toLowerCase();
                navigateGrid(dir);
                return;
            }
            if (e.key === 'Home') { e.preventDefault(); focusGalleryEdge('first'); return; }
            if (e.key === 'End') { e.preventDefault(); focusGalleryEdge('last'); return; }
            if (e.key === 'Enter' && State.cardFocusActive && !onControl) {
                e.preventDefault();
                const fi = getFocusedFilteredIndex();
                if (fi >= 0) openLightbox(fi);
                return;
            }
            if (e.key === ' ' && State.cardFocusActive && !onControl) {
                e.preventDefault();
                const img = getFocusedImage();
                const card = getFocusedCard();
                if (img && card) {
                    if (!State.selectionMode) toggleSelectionMode();
                    toggleImageSelection(img.filename, card);
                }
                return;
            }
            if (key === 't') {
                if (State.selectedImages.size > 0) {
                    e.preventDefault();
                    openBulkTagFlyup();
                    return;
                }
                if (State.cardFocusActive) {
                    e.preventDefault();
                    const img = getFocusedImage();
                    if (img) openGalleryTagFlyup(img);
                    return;
                }
            }
            if (e.key === 'Backspace') {
                if (removeLastFilter()) e.preventDefault();
                return;
            }
            if (e.key === 'Delete') {
                e.preventDefault();
                deleteSelectedOrFocusedImage();
                return;
            }
            if (key === 'd' && (State.cardFocusActive || State.selectedImages.size > 0)) {
                e.preventDefault();
                deleteSelectedOrFocusedImage();
                return;
            }
            if (key === 's') { e.preventDefault(); toggleSelectionMode(); return; }
            if (key === 'f') {
                e.preventDefault();
                if (State.selectedImages.size > 0) {
                    await bulkToggleFavorites();
                } else if (State.cardFocusActive) {
                    const img = getFocusedImage();
                    if (img) {
                        const isFav = await toggleFavorite(img.filename);
                        updateLocalState(img.filename, { is_favorite: isFav });
                    }
                } else {
                    Elements.favoriteFilterBtn.click();
                }
                return;
            }
            if (key === 'r' && State.cardFocusActive) {
                e.preventDefault();
                const img = getFocusedImage();
                const card = getFocusedCard();
                const titleText = card?.querySelector('.card-title-text');
                if (!img || !card) return;
                if (titleText?.getClientRects().length) {
                    startInlineRename(img, titleText, card);
                } else {
                    // Grouped files show no name in the gallery, so rename them in the lightbox
                    const fi = getFocusedFilteredIndex();
                    if (fi >= 0) {
                        openLightbox(fi);
                        Elements.lightboxHeaderFilename.click();
                    }
                }
                return;
            }
            if (key === 'u') { e.preventDefault(); Elements.untaggedFilterBtn.click(); return; }
        }
    });
}
