/** Filter bar: include/exclude tag filters, file name search, suggestions, and library-wide tag rename/delete. */
import { CONFIG } from './config.js';
import { State } from './state.js';
import { Elements } from './dom.js';
import { esc, formatCount, highlightMatch, nameContains } from './utils.js';
import { isPhoneLayout, setToggleButtonState, showToast } from './ui.js';
import { api } from './api.js';
import { applyFilters, loadData } from './data.js';
import { parseFilterExpressionTokens, pickSuggestion, splitTagTokens, tryTabCompletion } from './tags.js';
import { getLlmActionSummary } from './llm.js';
import { startDownload } from './upload.js';

const DESKTOP_PLACEHOLDER = 'Search tags and names, or paste a link';
const ROW_HEIGHT = 34;

function getFilterModeInfo(rawTerm) {
    if (splitDownload(rawTerm)) return { mode: 'download', label: 'Download', detail: 'save the image or video at this link to the library' };
    if (splitNameSearch(rawTerm)) return { mode: 'name', label: 'Name', detail: 'show files whose name contains this' };
    const token = rawTerm.trimStart().split(/\s+/).pop() || '';
    if (token.includes('>')) return { mode: 'rename', label: 'Rename', detail: 'old>new renames a tag on every file' };
    if (token.startsWith('--')) return { mode: 'delete', label: 'Delete', detail: token.length > 2 ? 'removes this tag from every file' : 'deletes tags that no file uses' };
    if (token.startsWith('-')) return { mode: 'exclude', label: 'Exclude', detail: 'hide files that have this tag' };
    if (token.startsWith('+')) return { mode: 'create', label: 'Create', detail: 'make a new tag without filtering' };
    return { mode: 'include', label: 'Include', detail: 'show files that have this tag' };
}

function appendSuggestionHeader(container, info) {
    const header = document.createElement('div');
    header.className = 'mode-head';
    header.innerHTML = `<span class="mode-label ${info.mode}">${esc(info.label)}</span><small>${esc(info.detail)}</small>`;
    container.appendChild(header);
}

function showSuggestions() {
    Elements.tagSuggestions.classList.remove('hidden');
}

function hideSuggestions() {
    Elements.tagSuggestions.classList.add('hidden');
    State.suggestionIndex = -1;
}

function resetTagSearch({ focus = false, render = true, clearOrphanedOnly = false } = {}) {
    Elements.tagSearch.value = '';
    State.suggestionIndex = -1;
    if (clearOrphanedOnly) State.showOrphanedOnly = false;
    if (focus) Elements.tagSearch.focus();
    if (render) renderSuggestions();
}

function releaseTagSearchConfirmSoon() {
    setTimeout(() => { State.confirmInProgress = false; }, CONFIG.CONFIRM_RESET_MS);
}

function updateFilterPlaceholder() {
    const hasChips = State.activeTags.size > 0 || State.excludeTags.size > 0 || State.nameTerms.size > 0;
    let placeholder = DESKTOP_PLACEHOLDER;
    if (hasChips) placeholder = '';
    else if (isPhoneLayout()) placeholder = State.images.length ? `Search ${formatCount(State.images.length, 'file')}` : 'Search';
    Elements.tagSearch.placeholder = placeholder;
}

/** A chip that drops its filter when clicked. A qualifier ('not' or 'name') shows in bold before the text. */
function createFilterChip(text, qualifier, onRemove) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = qualifier === 'name' ? 'chip chip-name' : 'chip';
    chip.title = 'Remove this filter';
    chip.setAttribute('aria-label', `Remove filter ${qualifier ? `${qualifier} ` : ''}${text}`);
    chip.innerHTML = `<span>${qualifier ? `<b>${qualifier}</b> ` : ''}${esc(text)}</span><span class="chip-x" aria-hidden="true"><svg class="i"><use href="#i-x"/></svg></span>`;
    chip.addEventListener('click', onRemove);
    return chip;
}

function appendFilterChips(container) {
    State.activeTags.forEach(t => container.appendChild(createFilterChip(t, '', () => toggleTagFilter(t))));
    State.excludeTags.forEach(t => container.appendChild(createFilterChip(t, 'not', () => toggleExcludeTag(t))));
    State.nameTerms.forEach(t => container.appendChild(createFilterChip(t, 'name', () => toggleNameTerm(t))));
}

/**
 * Fold the oldest chips the bar has no room for into the "+N" chip in front of them. While some
 * are folded, the suggestions list every filter above the tags.
 */
function foldFilterChips() {
    const container = Elements.activeTagsContainer;
    const more = Elements.moreFiltersBtn;
    const chips = [...container.children].filter(chip => !chip.classList.contains('chip-clear'));
    chips.forEach(chip => chip.classList.remove('hidden'));
    more.classList.add('hidden');
    let folded = 0;
    while (folded < chips.length && container.scrollWidth > container.clientWidth) {
        chips[folded++].classList.add('hidden');
        more.classList.remove('hidden');
        more.textContent = `+${folded}`;
        more.title = chips.slice(0, folded).map(chip => chip.textContent).join(', ');
        more.setAttribute('aria-label', `Show all filters, ${folded} more`);
    }
    Elements.filterPopChips.classList.toggle('hidden', !folded);
}

export function renderFilterBarTags() {
    const container = Elements.activeTagsContainer;
    container.innerHTML = '';
    appendFilterChips(container);
    Elements.filterPopChips.innerHTML = '';
    appendFilterChips(Elements.filterPopChips);
    if (State.activeTags.size + State.excludeTags.size + State.nameTerms.size >= 2) {
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'chip chip-clear';
        clear.textContent = 'Clear';
        clear.title = 'Remove every tag and name filter';
        clear.addEventListener('click', () => {
            State.activeTags.clear();
            State.excludeTags.clear();
            State.nameTerms.clear();
            applyFilters();
            renderFilterBarTags();
            Elements.tagSearch.focus();
        });
        container.appendChild(clear);
    }
    foldFilterChips();
    // Keep the end in view when the bar is too narrow even for "+N" and Clear
    container.scrollLeft = container.scrollWidth;
    updateFilterPlaceholder();
    // Suggestions leave out tags already in use, so they change with the filters
    if (!Elements.tagSuggestions.classList.contains('hidden')) renderSuggestions();
}

function leaveUntaggedFilter() {
    if (!State.showUntaggedOnly) return;
    State.showUntaggedOnly = false;
    setToggleButtonState(Elements.untaggedFilterBtn, false);
}

export function toggleTagFilter(t) {
    leaveUntaggedFilter();
    if (State.activeTags.has(t)) State.activeTags.delete(t);
    else { State.excludeTags.delete(t); State.activeTags.add(t); }
    applyFilters(); renderFilterBarTags();
}

function toggleExcludeTag(t) {
    leaveUntaggedFilter();
    if (State.excludeTags.has(t)) State.excludeTags.delete(t);
    else { State.activeTags.delete(t); State.excludeTags.add(t); }
    applyFilters(); renderFilterBarTags();
}

function toggleNameTerm(t) {
    State.nameTerms.has(t) ? State.nameTerms.delete(t) : State.nameTerms.add(t);
    applyFilters(); renderFilterBarTags();
}

/** Drop the filter whose chip is last in the bar. Returns false when there is none. */
export function removeLastFilter() {
    const names = [...State.nameTerms];
    const excludes = [...State.excludeTags];
    const tags = [...State.activeTags];
    if (names.length) toggleNameTerm(names.at(-1));
    else if (excludes.length) toggleExcludeTag(excludes.at(-1));
    else if (tags.length) toggleTagFilter(tags.at(-1));
    else return false;
    return true;
}

/** Move include and exclude filters on a renamed tag over to its new name. */
function renameTagInFilters(oldName, newName) {
    if (State.activeTags.delete(oldName)) {
        State.excludeTags.delete(newName);
        State.activeTags.add(newName);
    }
    if (State.excludeTags.delete(oldName)) {
        State.activeTags.delete(newName);
        State.excludeTags.add(newName);
    }
}

async function renameTagGlobally(tag) {
    State.confirmInProgress = true;
    const newName = prompt(`Rename "${tag}" on every file to:`, tag);
    const trimmed = newName?.trim().toLowerCase();
    if (!trimmed || trimmed === tag) {
        resetTagSearch({ focus: true, render: true });
        releaseTagSearchConfirmSoon();
        return;
    }
    // Keep confirmInProgress true through the entire async flow to prevent blur from hiding suggestions
    try {
        await api.post('/api/tags/rename', { old_tag: tag, new_tag: trimmed });
        renameTagInFilters(tag, trimmed);
        resetTagSearch({ render: false });
        await loadData();
        showToast(`Renamed "${tag}" to "${trimmed}"`);
    } finally {
        resetTagSearch({ focus: true, render: true });
        releaseTagSearchConfirmSoon();
    }
}

async function deleteTagGlobally(tag) {
    State.confirmInProgress = true;
    const confirmed = confirm(`Remove "${tag}" from every file? This cannot be undone.`);
    if (!confirmed) {
        resetTagSearch({ focus: true, render: true });
        releaseTagSearchConfirmSoon();
        return;
    }
    // Keep confirmInProgress true through the entire async flow to prevent blur from hiding suggestions
    try {
        await api.delete(`/api/tags/remove-all?tag=${encodeURIComponent(tag)}`);
        State.activeTags.delete(tag);
        State.excludeTags.delete(tag);
        resetTagSearch({ render: false });
        await loadData();
        showToast(`Deleted "${tag}"`);
    } finally {
        resetTagSearch({ focus: true, render: true });
        releaseTagSearchConfirmSoon();
    }
}

/** Tags that start with the term come first, then tags that only contain it; each part by use. */
function orderCandidates(tags, term) {
    const byUse = (a, b) => (State.tagCounts[b] || 0) - (State.tagCounts[a] || 0) || a.localeCompare(b);
    if (!term) return { ordered: [...tags].sort(byUse), dividerAt: -1 };
    const prefix = [];
    const rest = [];
    for (const t of tags) (t.toLowerCase().startsWith(term) ? prefix : rest).push(t);
    prefix.sort(byUse);
    rest.sort(byUse);
    return { ordered: [...prefix, ...rest], dividerAt: prefix.length && rest.length ? prefix.length : -1 };
}

function parseLastToken(rawTerm) {
    const lastToken = rawTerm.trimStart().split(/\s+/).pop() || '';
    const isGlobalDelete = lastToken.startsWith('--');
    const isExcludeMode = !isGlobalDelete && lastToken.startsWith('-');
    const isCreateMode = lastToken.startsWith('+');
    const prefix = isGlobalDelete ? '--' : isExcludeMode ? '-' : isCreateMode ? '+' : '';
    return { lastToken, prefix, isGlobalDelete, isExcludeMode, isCreateMode, term: lastToken.slice(prefix.length).toLowerCase().trim() };
}

/**
 * An '@' that starts a word begins a file name search, which runs to the end of the input so it
 * can hold spaces. Returns the expression before it and the search, or null when there is none.
 */
function splitNameSearch(rawTerm) {
    const at = rawTerm.search(/(?:^|\s)@/);
    if (at === -1) return null;
    return { before: rawTerm.slice(0, at), term: rawTerm.slice(rawTerm.indexOf('@', at) + 1).trim().toLowerCase() };
}

/** A link typed or pasted first in the filter bar downloads its image or video; the words after it are its tags. */
function splitDownload(rawTerm) {
    const [url, ...tags] = rawTerm.trim().split(/\s+/);
    if (!/^https?:\/\/\S+$/i.test(url)) return null;
    let site;
    try { site = new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
    return { url, site, tags: tags.map(t => t.replace(/^\+/, '').toLowerCase()).filter(Boolean) };
}

function noteRow(html, warn = false) {
    const note = document.createElement('div');
    note.className = `suggestion-note${warn ? ' warn' : ''}`;
    note.innerHTML = html;
    return note;
}

function renderSuggestions() {
    const list = Elements.tagSuggestionList;
    const rawTerm = Elements.tagSearch.value;
    const modeInfo = getFilterModeInfo(rawTerm);
    const { lastToken, term, isGlobalDelete, isExcludeMode, isCreateMode } = parseLastToken(rawTerm);

    const isOrphaned = t => !(State.tagCounts[t] > 0);
    list.innerHTML = '';

    // '?' auto-tags files, which the filter can't do
    if (rawTerm.trim() === '?') {
        appendSuggestionHeader(list, { mode: 'llm', label: 'Auto-tag', detail: 'works on files, not on the filter' });
        const llm = getLlmActionSummary();
        list.appendChild(noteRow(`<span>Select files, then type <code>?</code> in the tag editor to ${esc(llm.action)} them.</span><span class="tag-count-badge">${esc(llm.model)}</span>`));
        State.suggestionMatches = [];
        showSuggestions();
        return;
    }

    // a link downloads the image or video at it (on the server)
    const download = splitDownload(rawTerm);
    if (download) {
        appendSuggestionHeader(list, modeInfo);
        const tagged = download.tags.length
            ? `, tagged ${download.tags.map(t => `“${esc(t)}”`).join(', ')}.`
            : '. Type tags after the link to tag it as it arrives.';
        list.appendChild(noteRow(`<span>Enter downloads the image or video from <b>${esc(download.site)}</b> into the library${tagged}</span>`));
        State.suggestionMatches = [];
        showSuggestions();
        return;
    }

    // '--' deletes every tag that no file uses
    if (rawTerm.trim() === '--') {
        const orphanedTags = State.allTags.filter(isOrphaned);
        appendSuggestionHeader(list, modeInfo);
        if (!orphanedTags.length) {
            list.appendChild(noteRow('<span>No unused tags. Every tag is on at least one file.</span>'));
        } else {
            list.appendChild(noteRow(`<span>Enter deletes ${formatCount(orphanedTags.length, 'unused tag')} from the database.</span>`, true));
            const frag = document.createDocumentFragment();
            for (const t of orphanedTags) {
                const item = document.createElement('div');
                item.className = 'suggestion-item delete-mode';
                item.innerHTML = `<span class="suggestion-label">${esc(t)}</span><span class="tag-count-badge orphaned">0</span>`;
                frag.appendChild(item);
            }
            list.appendChild(frag);
        }
        State.suggestionMatches = [];
        showSuggestions();
        return;
    }

    // '@text' filters by file name, so there are no tags to suggest
    const nameSearch = splitNameSearch(rawTerm);
    if (nameSearch) {
        const count = State.filteredImages.filter(img => nameContains(img.filename, nameSearch.term)).length;
        appendSuggestionHeader(list, modeInfo);
        list.appendChild(noteRow(nameSearch.term
            ? `<span>${formatCount(count, 'file')} here ${count === 1 ? 'has' : 'have'} “${esc(nameSearch.term)}” in the name.</span>`
            : '<span>Type part of a file name, spaces and all, like <code>@beach house</code> or <code>@.mp4</code>.</span>'));
        State.suggestionMatches = [];
        showSuggestions();
        return;
    }

    // 'old>new' renames a tag everywhere: say what Enter would do
    if (modeInfo.mode === 'rename') {
        const [oldName, newName] = lastToken.split('>').map(s => s.trim().toLowerCase());
        appendSuggestionHeader(list, modeInfo);
        if (!State.allTags.includes(oldName)) {
            list.appendChild(noteRow(oldName ? `<span>No tag named “${esc(oldName)}”.</span>` : '<span>Type the tag to rename before <code>&gt;</code>.</span>', !!oldName));
        } else if (!newName || newName === oldName) {
            list.appendChild(noteRow(`<span>Type the new name for “${esc(oldName)}” after <code>&gt;</code>.</span>`));
        } else {
            const merge = State.allTags.includes(newName) ? ` “${esc(newName)}” already exists, so the two merge.` : '';
            list.appendChild(noteRow(`<span>Enter renames “${esc(oldName)}” to “${esc(newName)}” on ${formatCount(State.tagCounts[oldName] || 0, 'file')}.${merge}</span>`));
        }
        State.suggestionMatches = [];
        showSuggestions();
        return;
    }

    const orphanedTags = State.allTags.filter(isOrphaned);
    let candidates = State.allTags.filter(t => (!term || t.toLowerCase().includes(term)) && !State.activeTags.has(t) && !State.excludeTags.has(t));
    if (State.showOrphanedOnly) candidates = candidates.filter(isOrphaned);
    const { ordered, dividerAt } = orderCandidates(candidates, term);

    State.suggestionMatches = ordered;
    if (State.suggestionIndex >= ordered.length) State.suggestionIndex = ordered.length - 1;

    const canCreate = isCreateMode && term && !State.allTags.some(t => t.toLowerCase() === term);
    if (!ordered.length && !orphanedTags.length && !canCreate) {
        State.suggestionIndex = -1;
        if (!term && !State.showOrphanedOnly) { hideSuggestions(); return; }
        appendSuggestionHeader(list, modeInfo);
        const hint = modeInfo.mode === 'include' && term ? ` Type <code>+${esc(term)}</code> to create it.` : '';
        list.insertAdjacentHTML('beforeend', `<div class="no-results">No tag matches “${esc(term)}”.${hint}</div>`);
        showSuggestions();
        return;
    }

    appendSuggestionHeader(list, modeInfo);
    if (orphanedTags.length > 0) {
        const footer = document.createElement('div');
        footer.className = 'suggestions-footer';
        footer.innerHTML = `<span>${formatCount(orphanedTags.length, 'unused tag')}</span><button type="button">${State.showOrphanedOnly ? 'Show all' : 'Show only those'}</button>`;
        footer.querySelector('button').addEventListener('click', () => {
            State.showOrphanedOnly = !State.showOrphanedOnly;
            State.suggestionIndex = -1;
            renderSuggestions();
        });
        list.appendChild(footer);
    }

    const modeClass = isGlobalDelete ? ' delete-mode' : isExcludeMode ? ' exclude-mode' : '';
    const frag = document.createDocumentFragment();
    ordered.forEach((t, idx) => {
        if (idx === dividerAt) {
            const divider = document.createElement('div');
            divider.className = 'suggestion-divider';
            frag.appendChild(divider);
        }
        const item = document.createElement('div');
        item.className = `suggestion-item${modeClass}`;
        item.setAttribute('role', 'option');
        item.dataset.tag = t;
        const count = State.tagCounts[t] || 0;
        item.innerHTML = `
            <span class="suggestion-label">${highlightMatch(t, term)}</span>
            <span class="suggestion-tools">
                <button class="suggestion-rename" type="button" title="Rename everywhere" aria-label="Rename tag ${esc(t)} everywhere"><svg class="i i-xs" aria-hidden="true"><use href="#i-pencil"/></svg></button>
                <button class="suggestion-delete" type="button" title="Delete everywhere (Del)" aria-label="Delete tag ${esc(t)} everywhere"><svg class="i i-xs" aria-hidden="true"><use href="#i-x"/></svg></button>
            </span>
            <span class="tag-count-badge${count === 0 ? ' orphaned' : ''}" title="${formatCount(count, 'file')}">${count}</span>
        `;
        frag.appendChild(item);
    });
    list.appendChild(frag);

    if (canCreate) {
        const createItem = document.createElement('div');
        createItem.className = 'suggestion-item create-mode';
        createItem.innerHTML = `<span class="suggestion-label">Create “${esc(term)}”</span><span class="tag-count-badge">new</span>`;
        createItem.addEventListener('click', async () => {
            await api.post('/api/tags/create', { tag: term });
            showToast(`Created tag "${term}"`);
            resetTagSearch({ render: false });
            await loadData();
            resetTagSearch({ focus: true });
        });
        list.appendChild(createItem);
    }

    highlightSuggestion();
    showSuggestions();
}

/**
 * Mark the row at State.suggestionIndex and keep it in view inside the list (the list is its
 * offsetParent). Arrow keys call only this: redrawing every row took 50 ms per press at 400 tags.
 */
function highlightSuggestion() {
    const list = Elements.tagSuggestionList;
    list.querySelector('.suggestion-item.active')?.classList.remove('active');
    const activeItem = list.querySelectorAll('.suggestion-item[role="option"]')[State.suggestionIndex];
    if (activeItem) {
        activeItem.classList.add('active');
        const itemTop = activeItem.offsetTop;
        const itemBottom = itemTop + activeItem.offsetHeight;
        if (itemBottom > list.scrollTop + list.clientHeight) list.scrollTop = itemBottom - list.clientHeight;
        else if (itemTop < list.scrollTop) list.scrollTop = itemTop;
    } else if (State.suggestionIndex < 0) {
        list.scrollTop = 0;
    }
}

/** What clicking a suggestion does: show the tag's files, hide them after a -, or delete the tag after a --. */
function chooseSuggestion(tag) {
    const { isGlobalDelete, isExcludeMode } = parseLastToken(Elements.tagSearch.value);
    if (isGlobalDelete) {
        deleteTagGlobally(tag);
        return;
    }
    if (isExcludeMode) toggleExcludeTag(tag);
    else toggleTagFilter(tag);
    resetTagSearch({ clearOrphanedOnly: true });
}

/** Put a suggestion in place of the token being typed, keeping its - / -- / + prefix. */
function replaceLastToken(tag, { trailingSpace = false } = {}) {
    const toks = Elements.tagSearch.value.trimStart().split(/\s+/);
    toks[toks.length - 1] = parseLastToken(Elements.tagSearch.value).prefix + tag;
    Elements.tagSearch.value = toks.join(' ') + (trailingSpace ? ' ' : '');
}

/** The suggestion Enter takes for a tag to show or hide that is typed in part (never one to create or delete). */
function enterPick() {
    const { lastToken, isGlobalDelete, isCreateMode, term } = parseLastToken(Elements.tagSearch.value);
    if (isGlobalDelete || isCreateMode || lastToken.includes('>')) return null;
    return pickSuggestion(term, State.suggestionMatches);
}

async function applyFilterExpression() {
    let rawTerm = Elements.tagSearch.value;

    const download = splitDownload(rawTerm);
    if (download) {
        resetTagSearch({ render: false });
        hideSuggestions();
        await startDownload(download.url, download.tags);
        return;
    }

    const nameSearch = splitNameSearch(rawTerm);
    if (nameSearch) {
        if (nameSearch.term) toggleNameTerm(nameSearch.term);
        rawTerm = nameSearch.before;
        if (!rawTerm.trim()) { resetTagSearch(); return; }
    }

    if (rawTerm.trim() === '?') { showToast('Select files, then type ? in the tag editor to auto-tag them'); resetTagSearch(); return; }

    if (rawTerm.trim() === '--') {
        const orphaned = State.allTags.filter(t => !(State.tagCounts[t] > 0));
        if (orphaned.length === 0) { showToast('No unused tags to delete'); resetTagSearch(); return; }
        State.confirmInProgress = true;
        const confirmed = confirm(`Delete ${formatCount(orphaned.length, 'unused tag')} from the database? This cannot be undone.`);
        try {
            if (confirmed) {
                for (const tag of orphaned) {
                    await api.delete(`/api/tags/remove-all?tag=${encodeURIComponent(tag)}`);
                    State.activeTags.delete(tag);
                    State.excludeTags.delete(tag);
                }
                resetTagSearch({ render: false });
                await loadData();
                showToast(`Deleted ${formatCount(orphaned.length, 'unused tag')}`);
            }
        } finally {
            resetTagSearch({ focus: true, render: true });
            releaseTagSearchConfirmSoon();
        }
        return;
    }

    if (/\s/.test(rawTerm.trim())) {
        const fTokens = splitTagTokens(rawTerm, /\s+/);
        if (fTokens.includes('=')) { showToast('"=" only works in the bulk tag editor'); resetTagSearch(); return; }
        if (fTokens.includes('++')) { showToast('"++" only works in the bulk tag editor'); resetTagSearch(); return; }
        if (fTokens.includes('--')) { showToast('"--" must be the only token'); resetTagSearch(); return; }
        const { toDelete, toFilter, toExclude, toRename, toCreate } = parseFilterExpressionTokens(fTokens);
        let mutated = false;
        let confirmSet = false;
        try {
            if (toDelete.length > 0) {
                State.confirmInProgress = true;
                confirmSet = true;
                const confirmed = confirm(`Remove ${toDelete.map(t => `"${t}"`).join(', ')} from every file? This cannot be undone.`);
                if (confirmed) {
                    for (const tag of toDelete) {
                        await api.delete(`/api/tags/remove-all?tag=${encodeURIComponent(tag)}`);
                        mutated = true;
                        State.activeTags.delete(tag);
                        State.excludeTags.delete(tag);
                    }
                }
            }
            for (const { oldN, newN } of toRename) {
                await api.post('/api/tags/rename', { old_tag: oldN, new_tag: newN });
                mutated = true;
                renameTagInFilters(oldN, newN);
            }
            for (const tag of toCreate) {
                await api.post('/api/tags/create', { tag });
                mutated = true;
            }
            if (toCreate.length) showToast(`Created ${formatCount(toCreate.length, 'tag')}`);
            for (const tag of toExclude) toggleExcludeTag(tag);
            for (const tag of toFilter) toggleTagFilter(tag);
        } finally {
            resetTagSearch({ render: false });
            if (mutated) await loadData().catch(() => {});
            resetTagSearch({ focus: true, render: true });
            if (confirmSet) releaseTagSearchConfirmSoon();
        }
        return;
    }

    const term = rawTerm.trim();
    if (term === '=') { showToast('"=" only works in the bulk tag editor'); resetTagSearch(); return; }
    if (term === '++') { showToast('"++" only works in the bulk tag editor'); resetTagSearch(); return; }
    if (term.includes('>')) {
        const parts = term.split('>').map(s => s.trim().toLowerCase());
        const [oldN, newN] = parts;
        if (parts.length !== 2 || !oldN || !newN) { showToast('Rename syntax: oldname>newname'); return; }
        if (oldN === newN) { showToast(`"${oldN}" is already named that`); return; }
        if (!State.allTags.includes(oldN)) { showToast(`No tag named "${oldN}"`); return; }
        await api.post('/api/tags/rename', { old_tag: oldN, new_tag: newN });
        renameTagInFilters(oldN, newN);
        resetTagSearch({ render: false });
        await loadData();
        showToast(`Renamed "${oldN}" to "${newN}"`);
        resetTagSearch({ focus: true, render: true });
        return;
    }
    const { isGlobalDelete, isExcludeMode, isCreateMode, term: searchTerm } = parseLastToken(term);

    if (isCreateMode && searchTerm) {
        if (State.allTags.find(t => t.toLowerCase() === searchTerm)) {
            showToast(`Tag "${searchTerm}" already exists`);
        } else {
            const result = await api.post('/api/tags/create', { tag: searchTerm });
            if (result.success) {
                showToast(`Created tag "${searchTerm}"`);
                await loadData();
            }
        }
        resetTagSearch({ focus: true });
        return;
    }

    const tag = searchTerm ? State.allTags.find(t => t.toLowerCase() === searchTerm) || null : null;
    if (!tag) {
        if (searchTerm) showToast(`No tag named "${searchTerm}"`);
        return;
    }
    if (isGlobalDelete) {
        deleteTagGlobally(tag);
    } else if (isExcludeMode) {
        toggleExcludeTag(tag);
        resetTagSearch();
    } else {
        toggleTagFilter(tag);
        resetTagSearch();
    }
}

/**
 * On phones the filter bar sits at the bottom of the screen. Browsers that overlay the
 * on-screen keyboard instead of resizing the page would hide it, so lift it by the
 * keyboard's height.
 *
 * iOS scrolls the page when a field under where the keyboard opens takes focus, and only tells
 * the page the keyboard's height once it is fully open, so a search bar lifted only then made the
 * gallery jerk away and back. A tap on the bar therefore lifts it straight away, by the height the
 * keyboard had last time, and focuses it itself: iOS decides whether to scroll before a native
 * tap's focus event (React Aria's usePreventScroll does the same).
 */
function trackKeyboardInset() {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement.style;
    let keyboardHeight = Math.round(innerHeight * 0.45); // a guess, until a keyboard has been seen
    try { keyboardHeight = Number(localStorage.getItem('keyboardHeight')) || keyboardHeight; } catch { /* storage blocked */ }
    const setInset = (inset, viewportHeight) => {
        root.setProperty('--keyboard-inset', `${Math.round(inset)}px`);
        root.setProperty('--viewport-h', `${Math.round(viewportHeight)}px`); // the height left to the suggestions
    };
    const update = () => {
        // iOS reports a negative offsetTop while the page is pulled down past the top (pull to
        // refresh), which would read as a keyboard that many pixels tall
        const inset = Math.max(0, window.innerHeight - vv.height - Math.max(0, vv.offsetTop));
        if (inset > 100 && Math.round(inset) !== keyboardHeight) {
            keyboardHeight = Math.round(inset);
            try { localStorage.setItem('keyboardHeight', keyboardHeight); } catch { /* storage blocked */ }
        }
        setInset(inset, vv.height);
    };
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    update();

    const input = Elements.tagSearch;
    let startX = 0, startY = 0;
    input.addEventListener('touchstart', (e) => { ({ clientX: startX, clientY: startY } = e.touches[0]); }, { passive: true });
    input.addEventListener('touchend', (e) => {
        const { clientX, clientY } = e.changedTouches[0];
        const moved = Math.hypot(clientX - startX, clientY - startY) > 10;
        if (document.activeElement === input || moved || !e.cancelable) return; // a drag, or placing the caret
        e.preventDefault();
        input.focus();
    });
    input.addEventListener('focus', () => {
        if (!matchMedia('(pointer: coarse)').matches || innerHeight - vv.height > 100) return; // the keyboard is up already
        setInset(keyboardHeight, innerHeight - keyboardHeight);
        setTimeout(update, 1000); // the real height, or none for a hardware keyboard
    });
}

/**
 * iOS scrolls the page to bring a field that takes focus above the keyboard. On phones the search
 * bar sits at the bottom, where the keyboard opens, so each tap on it carried the gallery up by about
 * the keyboard's height and the closing keyboard left it there, one tap after another. From the tap
 * until a second after the keyboard closes, a scroll that no finger made is put back;
 * trackKeyboardInset() lifts the bar above the keyboard instead, and lifting it early enough
 * leaves iOS nothing to scroll.
 */
function holdScrollWhileSearching() {
    let heldY = null;
    let releaseTimer = 0;
    Elements.tagSearch.addEventListener('focus', () => {
        if (!matchMedia('(pointer: coarse)').matches) return;
        clearTimeout(releaseTimer);
        heldY = scrollY;
    });
    Elements.tagSearch.addEventListener('blur', () => { releaseTimer = setTimeout(() => { heldY = null; }, 1000); });
    addEventListener('touchmove', (e) => { if (!e.target.closest('.topbar-filter')) heldY = null; }, { passive: true }); // the user scrolls the gallery
    addEventListener('scroll', () => { if (heldY !== null && scrollY !== heldY) scrollTo(0, heldY); }, { passive: true });
}

/** Reset view toggles and tag/name filters back to the whole library. */
export function clearAllFilters() {
    const hadFilters = State.showFavoritesOnly || State.showUntaggedOnly
        || State.activeTags.size > 0 || State.excludeTags.size > 0 || State.nameTerms.size > 0;
    if (!hadFilters) return;
    State.showFavoritesOnly = false;
    setToggleButtonState(Elements.favoriteFilterBtn, false);
    leaveUntaggedFilter();
    State.activeTags.clear();
    State.excludeTags.clear();
    State.nameTerms.clear();
    applyFilters();
    renderFilterBarTags();
}

export function initFilters() {
    setToggleButtonState(Elements.favoriteFilterBtn, false);
    setToggleButtonState(Elements.untaggedFilterBtn, false);
    updateFilterPlaceholder();
    window.matchMedia('(max-width: 768px)').addEventListener('change', updateFilterPlaceholder);
    trackKeyboardInset();
    holdScrollWhileSearching();

    // All shows the whole library; Favorites and Untagged toggle their views
    Elements.allViewBtn.addEventListener('click', clearAllFilters);
    Elements.favoriteFilterBtn.addEventListener('click', () => {
        State.showFavoritesOnly = !State.showFavoritesOnly;
        setToggleButtonState(Elements.favoriteFilterBtn, State.showFavoritesOnly);
        leaveUntaggedFilter();
        applyFilters();
    });
    Elements.untaggedFilterBtn.addEventListener('click', () => {
        State.showUntaggedOnly = !State.showUntaggedOnly;
        setToggleButtonState(Elements.untaggedFilterBtn, State.showUntaggedOnly);
        if (State.showUntaggedOnly) {
            State.activeTags.clear(); State.excludeTags.clear();
            State.showFavoritesOnly = false;
            setToggleButtonState(Elements.favoriteFilterBtn, false);
        }
        applyFilters(); renderFilterBarTags();
    });

    // "+N" opens the suggestions, which list every filter while some are folded
    Elements.moreFiltersBtn.addEventListener('click', () => Elements.tagSearch.focus());
    new ResizeObserver(foldFilterChips).observe(document.getElementById('filterBar'));

    // Clicking the bar around the chips focuses the input
    document.getElementById('filterBar').addEventListener('mousedown', (e) => {
        if (e.target.closest('button, input, .pop')) return;
        e.preventDefault();
        Elements.tagSearch.focus();
    });

    let suggestDebounceTimer = null;
    Elements.tagSearch.addEventListener('input', () => {
        State.suggestionIndex = -1;
        State.showOrphanedOnly = false;
        clearTimeout(suggestDebounceTimer);
        suggestDebounceTimer = setTimeout(renderSuggestions, CONFIG.SUGGEST_DEBOUNCE_MS);
    });
    Elements.tagSearch.addEventListener('focus', renderSuggestions);
    Elements.tagSuggestionList.addEventListener('click', (e) => {
        const item = e.target.closest('.suggestion-item[data-tag]');
        if (!item) return;
        const tag = item.dataset.tag;
        if (e.target.closest('.suggestion-rename')) renameTagGlobally(tag);
        else if (e.target.closest('.suggestion-delete')) deleteTagGlobally(tag);
        else if (!e.target.closest('.suggestion-tools')) chooseSuggestion(tag);
    });
    // Keep clicks inside the suggestions from blurring the search input
    Elements.tagSuggestions.addEventListener('mousedown', (e) => e.preventDefault());
    let suggestionsPressedAt = 0;
    Elements.tagSuggestions.addEventListener('pointerdown', () => { suggestionsPressedAt = performance.now(); });
    Elements.tagSearch.addEventListener('blur', () => {
        if (State.confirmInProgress) return;
        // on a touch screen the keyboard closes with the blur and the bar drops to the bottom, so unless
        // a press in the suggestions caused it, close them at once, with no fade, or they hang in the air
        if (window.matchMedia('(pointer: coarse)').matches && performance.now() - suggestionsPressedAt > 500) {
            clearTimeout(suggestDebounceTimer);
            const pop = Elements.tagSuggestions;
            pop.style.transition = 'none';
            hideSuggestions();
            pop.offsetWidth; // apply the hiding before the transition comes back
            pop.style.transition = '';
            return;
        }
        setTimeout(() => {
            if (document.activeElement !== Elements.tagSearch) hideSuggestions();
        }, 200);
    });
    Elements.tagSearch.addEventListener('keydown', async (e) => {
        const matches = State.suggestionMatches;
        const suggestionsVisible = !Elements.tagSuggestions.classList.contains('hidden') && matches.length > 0;
        const pageSize = () => Math.max(1, Math.floor(Elements.tagSuggestionList.clientHeight / ROW_HEIGHT));
        const from = () => (State.suggestionIndex < 0 ? 0 : State.suggestionIndex);

        if (e.key === 'ArrowDown' && suggestionsVisible) {
            e.preventDefault();
            State.suggestionIndex = (State.suggestionIndex + 1) % matches.length;
            highlightSuggestion();
        } else if (e.key === 'ArrowUp' && suggestionsVisible) {
            e.preventDefault();
            State.suggestionIndex = (State.suggestionIndex - 1 + matches.length) % matches.length;
            highlightSuggestion();
        } else if (e.key === 'PageDown' && suggestionsVisible) {
            e.preventDefault();
            State.suggestionIndex = Math.min(from() + pageSize(), matches.length - 1);
            highlightSuggestion();
        } else if (e.key === 'PageUp' && suggestionsVisible) {
            e.preventDefault();
            State.suggestionIndex = Math.max(from() - pageSize(), 0);
            highlightSuggestion();
        } else if (e.key === 'Home' && suggestionsVisible) {
            e.preventDefault();
            State.suggestionIndex = 0;
            highlightSuggestion();
        } else if (e.key === 'End' && suggestionsVisible) {
            e.preventDefault();
            State.suggestionIndex = matches.length - 1;
            highlightSuggestion();
        } else if (e.key === 'Tab') {
            if (!Elements.tagSearch.value.trim()) return; // let Tab move focus as usual
            e.preventDefault();
            const highlighted = suggestionsVisible && State.suggestionIndex > -1 ? matches[State.suggestionIndex] : null;
            if (highlighted) {
                replaceLastToken(highlighted, { trailingSpace: true });
                State.suggestionIndex = -1;
                renderSuggestions();
                return;
            }
            tryTabCompletion(Elements.tagSearch.value, matches, {
                prefixChars: ['--', '-', '+'],
                setValue: v => { Elements.tagSearch.value = v; },
                onComplete: () => { State.suggestionIndex = -1; renderSuggestions(); }
            });
        } else if (e.key === 'Enter') {
            e.preventDefault();
            // Match what is typed now, not what was typed when the suggestions were last drawn
            clearTimeout(suggestDebounceTimer);
            renderSuggestions();
            // A highlighted suggestion stands in for the token being typed, and so does the one a
            // tag typed in part picks: a phone has no Tab or arrow keys to choose it with
            const pick = State.suggestionIndex > -1 ? State.suggestionMatches[State.suggestionIndex] : enterPick();
            // On its own it does what clicking it does, which keeps a tag with spaces in it whole
            if (pick && !/\s/.test(Elements.tagSearch.value.trim())) { chooseSuggestion(pick); return; }
            if (pick) replaceLastToken(pick);
            await applyFilterExpression();
        } else if (e.key === 'Delete' && suggestionsVisible && State.suggestionIndex > -1) {
            e.preventDefault();
            const tag = matches[State.suggestionIndex];
            if (tag) deleteTagGlobally(tag);
        } else if (e.key === 'Escape') {
            hideSuggestions();
            State.showOrphanedOnly = false;
        } else if (e.key === 'Backspace' && !Elements.tagSearch.value) {
            removeLastFilter();
        }
    });
}
