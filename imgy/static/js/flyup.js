/** Tag editors for a gallery card, the bulk selection, and the lightbox. */
import { CONFIG } from './config.js';
import { getCurrentLightboxImage, getImagesByFilenames, getSelectedFilenames, refreshBulkVirtualTags, State } from './state.js';
import { ActiveFlyup, Elements } from './dom.js';
import { esc, formatCount, getDisplayFilename, highlightMatch, isVideo } from './utils.js';
import { isPhoneLayout, showToast } from './ui.js';
import { processBulkTagsFromInput, updateSelectionBar } from './selection.js';
import { addTags, removeTags } from './actions.js';
import { collectTagMutations, getCommonTags, pickSuggestion, planTagExpression, splitTagTokens, tryTabCompletion } from './tags.js';
import { toggleTagFilter } from './filters.js';
import { closeLightbox, renderLightboxTagBar } from './lightbox.js';
import { llmQueueAdd } from './llm.js';
import { getLlmSettings } from './settings.js';

const SINGLE_PLACEHOLDER = 'tag  +new  -remove  old>new';
const BULK_PLACEHOLDER = 'tag  +new  -remove  old>new  =  ++  ?';
const PLUS = '<svg class="i" aria-hidden="true"><use href="#i-plus"/></svg>'; // phones show it in front of a match
// A phone's keyboard keeps the symbols two layers down, so there the editor asks for none of them
const placeholder = (bulk) => isPhoneLayout() ? 'Add a tag' : bulk ? BULK_PLACEHOLDER : SINGLE_PLACEHOLDER;

export function isGalleryTagFlyupOpen() {
    return Elements.galleryTagFlyup.classList.contains('active');
}

export function isLightboxTagFlyupOpen() {
    return Elements.lightboxTagFlyup.classList.contains('active');
}

let _galleryCloseTimer = 0;

export function openGalleryTagFlyup(img) {
    clearTimeout(_galleryCloseTimer);
    State.bulkTagFlyupMode = false;
    State.currentQuickTagImage = img;
    State.quickTagIndex = -1;
    ActiveFlyup.setGallery();
    const flyup = Elements.galleryTagFlyup;
    const onViewer = Elements.lightbox.classList.contains('active');
    flyup.classList.remove('hidden', 'bulk-mode');
    flyup.classList.toggle('on-viewer', onViewer);
    Elements.lightboxTagTab.classList.toggle('active', onViewer);
    const meta = onViewer ? Elements.lightboxMetaLine.textContent : '';
    Elements.galleryTagMeta.textContent = meta;
    Elements.galleryTagMeta.classList.toggle('hidden', !meta);
    Elements.galleryTagThumb.src = img.thumbnail_url || img.url;
    Elements.galleryTagEyebrow.textContent = 'Tags';
    Elements.galleryTagTitle.textContent = getDisplayFilename(img.filename);
    Elements.bulkTagBtn.classList.remove('active');
    ActiveFlyup.input.value = '';
    ActiveFlyup.input.placeholder = placeholder(false);
    focusFlyupPanel(flyup);
    renderActiveQuickTagPanel();
}

export function openBulkTagFlyup() {
    if (State.selectedImages.size === 0) return;
    clearTimeout(_galleryCloseTimer);
    State.bulkTagFlyupMode = true;
    State.currentQuickTagImage = { filename: '__bulk__', _bulkFilenames: getSelectedFilenames() };
    refreshBulkVirtualTags(State.currentQuickTagImage);
    State.quickTagIndex = -1;
    ActiveFlyup.setGallery();
    const flyup = Elements.galleryTagFlyup;
    flyup.classList.remove('hidden', 'on-viewer');
    flyup.classList.add('bulk-mode');
    Elements.galleryTagMeta.classList.add('hidden');
    Elements.galleryTagThumb.removeAttribute('src');
    Elements.galleryTagEyebrow.textContent = 'Bulk tags';
    Elements.galleryTagTitle.textContent = `${State.selectedImages.size} selected`;
    Elements.bulkTagBtn.classList.add('active');
    ActiveFlyup.input.value = '';
    ActiveFlyup.input.placeholder = placeholder(true);
    focusFlyupPanel(flyup);
    renderActiveQuickTagPanel();
}

export function closeGalleryTagFlyup() {
    if (!isGalleryTagFlyupOpen()) return;
    const flyup = Elements.galleryTagFlyup;
    flyup.classList.remove('active');
    Elements.quickTagInput.blur();
    Elements.bulkTagBtn.classList.remove('active');
    Elements.lightboxTagTab.classList.remove('active');
    const cleanup = () => {
        if (flyup.classList.contains('active')) return;
        flyup.classList.add('hidden');
        flyup.classList.remove('bulk-mode', 'on-viewer');
        Elements.galleryTagMeta.classList.add('hidden');
        Elements.quickTagInput.placeholder = SINGLE_PLACEHOLDER;
        State.bulkTagFlyupMode = false;
        State.currentQuickTagImage = null;
        State.quickTagIndex = -1;
    };
    flyup.addEventListener('transitionend', cleanup, { once: true });
    clearTimeout(_galleryCloseTimer);
    _galleryCloseTimer = setTimeout(cleanup, CONFIG.FLYUP_CLOSE_DELAY_MS);
}

export function syncBulkFlyupSelection() {
    if (!State.bulkTagFlyupMode || !State.currentQuickTagImage) return;
    if (State.selectedImages.size === 0) {
        closeGalleryTagFlyup();
        return;
    }
    State.currentQuickTagImage._bulkFilenames = getSelectedFilenames();
    Elements.galleryTagTitle.textContent = `${State.selectedImages.size} selected`;
    refreshBulkVirtualTags(State.currentQuickTagImage);
    renderActiveQuickTagPanel();
}

export function openLightboxTagFlyup() {
    const img = getCurrentLightboxImage();
    if (!img) return;
    clearTimeout(_galleryCloseTimer);
    ActiveFlyup.setLightbox();
    State.currentQuickTagImage = img;
    State.quickTagIndex = -1;
    Elements.lightboxTagFlyup.classList.remove('hidden');
    Elements.lightboxTagBtn.classList.add('active');
    Elements.lightboxTagTab.classList.add('active');
    ActiveFlyup.input.value = '';
    focusFlyupPanel(Elements.lightboxTagFlyup);
    renderActiveQuickTagPanel();
}

export function closeLightboxTagFlyup() {
    closeGalleryTagFlyup(); // the editor a phone's viewer opens
    const flyup = Elements.lightboxTagFlyup;
    if (!isLightboxTagFlyupOpen() && flyup.classList.contains('hidden')) return;
    // The lightbox editor sits inline in the details panel, so it closes at once
    flyup.classList.remove('active');
    flyup.classList.add('hidden');
    Elements.lightboxTagBtn.classList.remove('active');
    Elements.lightboxTagTab.classList.remove('active');
    if (document.activeElement === Elements.lightboxTagInput) Elements.lightboxTagInput.blur();
    ActiveFlyup.setGallery();
    State.currentQuickTagImage = null;
    State.quickTagIndex = -1;
}

export function toggleLightboxTagFlyup() {
    // A phone's viewer opens the gallery's editor over the picture: it follows the keyboard up,
    // where the viewer's own sits at the bottom of the screen with its matches behind the keys
    if (isPhoneLayout()) {
        if (isGalleryTagFlyupOpen()) closeGalleryTagFlyup();
        else {
            const img = getCurrentLightboxImage();
            if (img) openGalleryTagFlyup(img);
        }
        return;
    }
    if (isLightboxTagFlyupOpen()) closeLightboxTagFlyup();
    else openLightboxTagFlyup();
}

export function refreshLightboxAfterTagEdit() {
    if (!Elements.lightbox.classList.contains('active')) return;
    const img = getCurrentLightboxImage();
    if (img) renderLightboxTagBar(img.tags || [], img.filename);
}

function focusFlyupPanel(panel) {
    requestAnimationFrame(() => {
        panel.classList.add('active');
        ActiveFlyup.input.focus();
    });
}

/** The files the open editor works on: one file, or the bulk selection. */
function getEditorFiles() {
    const img = State.currentQuickTagImage;
    if (!img) return [];
    return State.bulkTagFlyupMode ? getImagesByFilenames(img._bulkFilenames || []) : [img];
}

/** The suggestion Enter takes: the highlighted one, or the one a tag typed in part picks (never a +new one). */
function enterPick() {
    if (State.quickTagIndex > -1) return State.quickTagMatches[State.quickTagIndex];
    const { term, isAdd } = getQuickTagLastToken();
    return isAdd ? null : pickSuggestion(term, State.quickTagMatches);
}

/** A plain word that is no tag yet: not a command, a rename, or a word with - or + in front. */
const isNewWord = (token) => !/^[-+]|>|^[?=]$/.test(token) && !State.allTags.includes(token.toLowerCase());

/**
 * The tokens Enter applies, with the suggestion it takes (or the one clicked) in place of the word
 * being typed, kept whole if it has spaces. On a phone a new word makes a tag without its +.
 */
function enterTokens(pick = enterPick()) {
    const tokens = splitTagTokens(ActiveFlyup.input.value, State.bulkTagFlyupMode ? /[\s,]+/ : /\s+/);
    const { raw, isRemove } = getQuickTagLastToken();
    if (pick) tokens.splice(raw ? -1 : tokens.length, 1, (isRemove ? '-' : '') + pick);
    return isPhoneLayout() ? tokens.map(t => isNewWord(t) ? '+' + t : t) : tokens;
}

function currentPlan() {
    const bulk = State.bulkTagFlyupMode;
    const files = getEditorFiles();
    const s = getLlmSettings();
    const it = bulk && files.length !== 1 ? 'them' : 'it';
    let verbs = `look at ${it} (renaming and tagging are both off in Settings)`;
    if (s.doTags && s.doRename) verbs = `tag and rename ${it}`;
    else if (s.doTags) verbs = `tag ${it}`;
    else if (s.doRename) verbs = `rename ${it}`;
    return planTagExpression(enterTokens(), { bulk, files, llm: { model: s.model, verbs } });
}

/** The preview under the input: what Enter would do with each token. */
function renderQuickTagHint(plan) {
    if (!ActiveFlyup.hint) return;
    // On a phone the lit match says what Enter adds; only a warning or the typed syntax is spelled out
    const plain = isPhoneLayout() && !/(^|\s)[-+?=]|>/.test(ActiveFlyup.input.value);
    const rows = plain ? plan.rows.filter(r => r.cls === 'warn') : plan.rows;
    ActiveFlyup.hint.innerHTML = rows.length
        ? `<div class="plan">${rows.map(r => `<code class="${r.cls}">${esc(r.code)}</code><span${r.alert ? ' class="warn"' : ''}>${r.html}</span>`).join('')}</div>`
        : '';
}

export function renderActiveQuickTagPanel() {
    if (!State.currentQuickTagImage) return;
    renderQuickTagSuggestions(); // first: the preview shows the suggestion Enter would take
    const plan = currentPlan();
    renderQuickTagHint(plan);
    renderQuickTagCurrent(plan);
}

function resetQuickTagInput({ focus = false, lightboxRefresh = false } = {}) {
    ActiveFlyup.input.value = '';
    State.quickTagIndex = -1;
    renderActiveQuickTagPanel();
    if (lightboxRefresh) refreshLightboxAfterTagEdit();
    if (focus) ActiveFlyup.input.focus();
}

function appendSection(container, title, note = '', kind = '') {
    const section = document.createElement('div');
    section.className = `flyup-section ${kind}`;
    section.innerHTML = `<div class="flyup-section-title">${esc(title)}${note ? ` <small>${esc(note)}</small>` : ''}</div>`;
    container.appendChild(section);
    return section;
}

/** The tags already on the file or selection, marked with what the typed expression changes. */
function renderQuickTagCurrent(plan) {
    const img = State.currentQuickTagImage;
    const container = ActiveFlyup.current;
    if (!img || !container) return;
    const bulk = State.bulkTagFlyupMode;
    const files = getEditorFiles();
    const tags = img.tags || [];
    const countOf = (t) => files.filter(f => f.tags?.includes(t)).length;
    const ordered = bulk ? [...tags].sort((a, b) => countOf(b) - countOf(a) || a.localeCompare(b)) : tags;

    container.innerHTML = '';
    const section = appendSection(container, bulk ? 'On the selection' : 'On this file', tags.length ? formatCount(tags.length, 'tag') : '');
    const row = document.createElement('div');
    row.className = 'chips';
    plan.adds.forEach(t => {
        if (tags.includes(t)) return;
        const chip = document.createElement('span');
        chip.className = 'chip chip--new';
        chip.textContent = `+ ${t}`;
        row.appendChild(chip);
    });
    ordered.forEach(t => {
        const chip = document.createElement('span');
        chip.className = `chip${plan.removes.has(t) ? ' chip--rm' : ''}`;
        const count = bulk ? countOf(t) : 0;
        chip.innerHTML = `<button class="chip-label" type="button" title="Show files tagged ${esc(t)}">${esc(t)}</button>`
            + (bulk ? `<span class="chip-n" title="On ${formatCount(count, 'file')}">${count}</span>` : '')
            + `<button class="chip-x" type="button" title="Remove" aria-label="Remove ${esc(t)} from ${bulk ? 'the selection' : 'this file'}"><svg class="i" aria-hidden="true"><use href="#i-x"/></svg></button>`;
        chip.querySelector('.chip-label').addEventListener('click', () => {
            const onViewer = Elements.galleryTagFlyup.classList.contains('on-viewer');
            toggleTagFilter(t);
            closeGalleryTagFlyup();
            if (onViewer) {
                closeLightbox();
                showToast(`Filtered by ${t}`);
            }
        });
        chip.querySelector('.chip-x').addEventListener('click', () => removeQuickTagFromContext(img, t));
        row.appendChild(chip);
    });
    if (!row.children.length) row.innerHTML = `<span class="flyup-empty">${bulk ? 'None of the selected files have tags.' : 'No tags yet.'}</span>`;
    section.appendChild(row);
}

function getQuickTagLastToken() {
    const val = ActiveFlyup.input.value;
    const tokens = val.split(State.bulkTagFlyupMode ? /[\s,]+/ : /\s+/);
    const raw = tokens[tokens.length - 1] || '';
    const isRemove = raw.startsWith('-');
    const isAdd = raw.startsWith('+');
    const term = (isRemove || isAdd ? raw.slice(1) : raw).toLowerCase();
    return { raw, term, isRemove, isAdd };
}

/** Put a tag in place of the token being typed, keeping its - or + prefix. */
function replaceQuickTagLastToken(tag) {
    const val = ActiveFlyup.input.value;
    const { raw } = getQuickTagLastToken();
    const prefix = raw.startsWith('-') ? '-' : raw.startsWith('+') ? '+' : '';
    const head = raw ? val.slice(0, val.length - raw.length) : val;
    ActiveFlyup.input.value = `${head}${prefix}${tag} `;
}

function quickTagInsertSuggestion(tag) {
    replaceQuickTagLastToken(tag);
    State.quickTagIndex = -1;
    renderActiveQuickTagPanel();
    ActiveFlyup.input.focus();
}

async function removeQuickTagFromContext(img, tag) {
    if (!img) return;
    if (State.bulkTagFlyupMode) {
        const targets = getSelectedFilenames();
        if (!targets.length) { closeGalleryTagFlyup(); return; }
        await removeTags(targets, [tag]);
        syncBulkFlyupSelection();
        updateSelectionBar();
        if (!isGalleryTagFlyupOpen()) return;
    } else {
        await removeTags([img.filename], [tag]);
    }
    resetQuickTagInput({ focus: true, lightboxRefresh: true });
}

function insertQuickCommand(command) {
    ActiveFlyup.input.value = command;
    State.quickTagIndex = -1;
    renderActiveQuickTagPanel();
    ActiveFlyup.input.focus();
}

function renderQuickTagSuggestions() {
    const container = ActiveFlyup.suggestions;
    const img = State.currentQuickTagImage;
    const bulk = State.bulkTagFlyupMode;
    const existing = img?.tags || [];
    const { term, isRemove } = getQuickTagLastToken();
    const raw = ActiveFlyup.input.value.trim();
    const phone = isPhoneLayout();
    container.innerHTML = '';

    // Commands and renames are explained by the preview above; nothing to suggest
    if (['?', '--', '=', '++'].includes(raw) || term.includes('>')) {
        State.quickTagMatches = [];
        State.quickTagIndex = -1;
        return;
    }

    let matches = [];
    if (term) {
        const pool = isRemove ? existing : bulk ? State.allTags : State.allTags.filter(t => !existing.includes(t));
        const byUse = (a, b) => (State.tagCounts[b] || 0) - (State.tagCounts[a] || 0) || a.localeCompare(b);
        const hits = pool.filter(t => t.toLowerCase().includes(term));
        matches = [
            ...hits.filter(t => t.toLowerCase().startsWith(term)).sort(byUse),
            ...hits.filter(t => !t.toLowerCase().startsWith(term)).sort(byUse)
        ];
    }
    State.quickTagMatches = matches;
    if (State.quickTagIndex >= matches.length) State.quickTagIndex = matches.length - 1;

    if (!term) {
        State.quickTagIndex = -1;
        const files = getEditorFiles();
        const actions = document.createElement('div');
        actions.className = 'chips';
        const addAction = (code, label, { warn = false, disabled = false, title = '' } = {}) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `mini${warn ? ' warn' : ''}`;
            btn.innerHTML = `<code>${esc(code)}</code>${esc(label)}`;
            if (title) btn.title = title;
            btn.disabled = disabled;
            btn.addEventListener('click', () => insertQuickCommand(code));
            actions.appendChild(btn);
        };
        const imageCount = files.filter(f => !isVideo(f.filename)).length;
        if (imageCount) addAction('?', bulk ? `Auto-tag ${imageCount}` : 'Auto-tag', { title: 'Ask the vision LLM for tags and a name' });
        if (bulk) {
            addAction('=', 'Equalize', { title: 'Give every selected file all their tags' });
            addAction('++', 'Group', { disabled: files.length < 2, title: files.length < 2 ? 'Select at least 2 files to group' : 'Group the selected files' });
        }
        if (existing.length) addAction('--', phone ? 'Clear all' : 'Clear all tags', { warn: true });
        if (actions.children.length) appendSection(container, 'Actions', '', 'flyup-actions').appendChild(actions);

        const common = getCommonTags(8, bulk ? [] : existing);
        if (common.length) {
            const chips = document.createElement('div');
            chips.className = 'chips';
            common.forEach(tag => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'chip chip-pick';
                btn.innerHTML = esc(tag) + (phone ? `<span class="chip-n">${State.tagCounts[tag] || 0}</span>` : '');
                btn.title = bulk ? `Add ${tag} to the expression` : `Add ${tag}`;
                btn.dataset.tag = tag;
                chips.appendChild(btn);
            });
            appendSection(container, phone ? 'Most used' : 'Common tags', '', 'flyup-common').appendChild(chips);
        }
        return;
    }

    // On a phone a tap has to do what the keyboard's missing keys would: the match Enter takes is
    // lit, and a word that is no tag yet gets a row that creates it
    const lit = phone ? enterPick() ?? (matches.includes(term) ? term : null) : null;
    const newTag = phone && !isRemove && isNewWord(term) ? term : null;

    // Nothing matches: the preview above already says what Enter would do
    if (!matches.length && !newTag) {
        State.quickTagIndex = -1;
        return;
    }

    const section = appendSection(container, isRemove ? `Tags on ${bulk ? 'the selection' : 'this file'}` : 'Matching tags');
    const list = document.createElement('div');
    list.className = 'match-list';
    // Removing from a selection: count the selected files that have the tag, not the whole library
    const selected = bulk && isRemove ? getEditorFiles() : null;
    matches.forEach((t, idx) => {
        const item = document.createElement('div');
        item.className = `match-item${idx === State.quickTagIndex || t === lit ? ' active' : ''}${isRemove ? ' delete-mode' : ''}`;
        const count = selected ? selected.filter(f => f.tags?.includes(t)).length : State.tagCounts[t] || 0;
        const countTitle = selected ? `On ${count} of ${formatCount(selected.length, 'selected file')}` : formatCount(count, 'file');
        item.innerHTML = `${PLUS}<span>${highlightMatch(t, term)}</span><span class="tag-count-badge" title="${countTitle}">${count}</span>`;
        item.dataset.tag = t;
        list.appendChild(item);
    });
    if (newTag) {
        const item = document.createElement('div');
        item.className = `match-item match-new${lit ? '' : ' active'}`;
        item.innerHTML = `${PLUS}<span>${esc(newTag)}</span><span class="tag-count-badge">New tag</span>`;
        item.dataset.tag = newTag;
        list.appendChild(item);
    }
    section.appendChild(list);
    const activeItem = list.children[State.quickTagIndex];
    if (activeItem) activeItem.scrollIntoView({ block: 'nearest' });
}

export function initFlyups() {
    document.addEventListener('mousedown', (e) => {
        if (isGalleryTagFlyupOpen() &&
            !Elements.galleryTagFlyup.contains(e.target) &&
            !e.target.closest('.tag-btn, #lightboxTagTab') &&
            !e.target.closest('.selection-bar')) {
            closeGalleryTagFlyup();
        }
        if (isLightboxTagFlyupOpen() &&
            !e.target.closest('.lb-sec-tags') &&
            !e.target.closest('#lightboxTagBtn, #lightboxTagTab')) {
            closeLightboxTagFlyup();
        }
    });

    // Phones have no Esc key
    Elements.closeGalleryTagFlyupBtn.addEventListener('click', closeGalleryTagFlyup);

    // Shared handlers for the gallery and lightbox inputs
    function handleQuickTagInput() {
        State.quickTagIndex = -1;
        renderActiveQuickTagPanel();
    }

    async function handleQuickTagBulkMode(tokens, img) {
        try {
            await processBulkTagsFromInput(tokens);
        } catch (err) {
            console.error('Bulk tag operation failed:', err);
        } finally {
            if (State.currentQuickTagImage === img) {
                syncBulkFlyupSelection();
                if (isGalleryTagFlyupOpen()) resetQuickTagInput();
            }
            updateSelectionBar();
        }
    }

    async function handleQuickTagSingleImage(tokens, img) {
        // '?' asks the LLM for tags and a name
        if (tokens.length === 1 && tokens[0] === '?') {
            llmQueueAdd(img.filename);
            resetQuickTagInput();
            return;
        }

        // '--' clears every tag
        if (tokens.length === 1 && tokens[0] === '--') {
            const allImgTags = [...(img.tags || [])];
            if (allImgTags.length === 0) { showToast('No tags to remove'); return; }
            await removeTags([img.filename], allImgTags);
            resetQuickTagInput({ lightboxRefresh: true });
            showToast(`Removed ${formatCount(allImgTags.length, 'tag')}`);
            return;
        }

        const { toAdd, toRemove, toRename } = collectTagMutations(tokens, {
            availableTags: State.allTags,
            existingTags: img.tags || [],
            showUnavailablePlain: false,
            removeMissingMessage: tag => `"${tag}" is not on this file`,
            renameMissingMessage: tag => `"${tag}" is not on this file`
        });
        // Add before removing, so a failed request leaves the file with both tags, not neither
        for (const { oldName, newName } of toRename) {
            await addTags(img.filename, [newName]);
            await removeTags([img.filename], [oldName]);
        }
        if (toAdd.length > 0) {
            await addTags(img.filename, toAdd);
        }
        if (toRemove.length > 0) {
            await removeTags([img.filename], toRemove);
        }
        if (toAdd.length === 0 && toRemove.length === 0 && toRename.length === 0) return;

        resetQuickTagInput({ lightboxRefresh: true });
    }

    /** Apply what is typed. A clicked suggestion comes as `pick`; without one Enter chooses, as enterPick() says. */
    async function applyTagExpression(pick) {
        const img = State.currentQuickTagImage;
        if (!img) return;

        // A highlighted suggestion stands in for the token being typed, and so does the one a
        // tag typed in part picks: a phone has no Tab or arrow keys to choose it with
        const tokens = enterTokens(pick);
        if (!State.bulkTagFlyupMode && tokens.includes('=')) { showToast('"=" only works on a selection'); return; }
        if (!State.bulkTagFlyupMode && tokens.includes('++')) { showToast('"++" only works on a selection'); return; }
        if (tokens.includes('?') && tokens.length > 1) { showToast('"?" must be the only token'); return; }
        if (tokens.includes('--') && tokens.length > 1) { showToast('"--" must be the only token'); return; }

        if (tokens.length === 0) return;

        if (State.bulkTagFlyupMode) {
            await handleQuickTagBulkMode(tokens, img);
        } else {
            await handleQuickTagSingleImage(tokens, img);
        }
    }

    // A click on a suggestion is Enter with that tag in place of the word being typed, so the words
    // before it are applied too. On a selection it only completes the word, as Tab does, unless
    // this is a phone, where Enter is no easier to reach than Tab.
    function handleSuggestionClick(e) {
        const tag = e.target.closest('.match-item, .chip-pick')?.dataset.tag;
        if (!tag) return;
        if (State.bulkTagFlyupMode && !isPhoneLayout()) quickTagInsertSuggestion(tag);
        else applyTagExpression(tag);
    }
    // The input keeps the focus through a click in its editor
    const keepFocus = (e) => { if (e.target.tagName !== 'INPUT') e.preventDefault(); };

    async function handleQuickTagKeydown(e) {
        const matches = State.quickTagMatches;
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (matches.length > 0) {
                State.quickTagIndex = (State.quickTagIndex + 1) % matches.length;
                renderActiveQuickTagPanel();
            }
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (matches.length > 0) {
                State.quickTagIndex = (State.quickTagIndex - 1 + matches.length) % matches.length;
                renderActiveQuickTagPanel();
            }
        } else if (e.key === 'Tab') {
            e.preventDefault();
            const highlighted = State.quickTagIndex > -1 ? matches[State.quickTagIndex] : null;
            if (highlighted) {
                quickTagInsertSuggestion(highlighted);
                return;
            }
            const rawQVal = ActiveFlyup.input.value;
            if (rawQVal.trim() === '?') return;
            tryTabCompletion(rawQVal, matches, {
                prefixChars: ['-', '+'],
                setValue: v => { ActiveFlyup.input.value = v; },
                onComplete: () => { State.quickTagIndex = -1; renderActiveQuickTagPanel(); }
            });
        } else if (e.key === 'Enter') {
            e.preventDefault();
            await applyTagExpression();
        } else if (e.key === 'Escape') {
            // Handled here, so the global shortcut doesn't also close the lightbox behind the editor
            e.stopPropagation();
            if (isLightboxTagFlyupOpen()) {
                closeLightboxTagFlyup();
            } else {
                closeGalleryTagFlyup();
            }
            e.target.blur();
        }
    }

    Elements.quickTagInput.addEventListener('input', handleQuickTagInput);
    Elements.quickTagInput.addEventListener('keydown', handleQuickTagKeydown);
    Elements.lightboxTagInput.addEventListener('input', handleQuickTagInput);
    Elements.lightboxTagInput.addEventListener('keydown', handleQuickTagKeydown);
    for (const editor of [Elements.galleryTagFlyup, Elements.lightboxTagFlyup]) {
        editor.addEventListener('click', handleSuggestionClick);
        editor.addEventListener('mousedown', keepFocus);
    }
}
