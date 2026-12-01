// Upload window: shows the image, asks for tags, and sends both to Imgy. This page runs with the
// extension's host permission, so it can fetch an image from any site and post it to Imgy.
const form = document.getElementById('form');
const preview = document.getElementById('preview');
const tagsInput = document.getElementById('tags');
const tagChoices = document.getElementById('tagChoices');
const sendButton = document.getElementById('send');
const settingsButton = document.getElementById('settings');
const status = document.getElementById('status');

const src = new URLSearchParams(location.search).get('src') || '';
const extensionOfType = {
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/gif': '.gif',
    'image/webp': '.webp', 'image/bmp': '.bmp', 'image/x-ms-bmp': '.bmp', 'image/x-bmp': '.bmp',
};
const IMAGE_ACCEPT = 'image/webp,image/png,image/jpeg,image/gif,image/bmp,*/*;q=0.8';
let server = '';
let headers = {}; // the password, when Imgy has one (see options.js)
let knownTags = [];

function setStatus(text, isError = false) {
    status.textContent = text;
    status.classList.toggle('error', isError);
}

/**
 * The file name Imgy gets: the last part of an http(s) URL, capped in length, with an extension
 * from the content type unless it already ends in one Imgy takes.
 */
function fileNameFor(blob) {
    let name = 'image';
    try {
        const parsed = new URL(src);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            const candidate = decodeURIComponent(parsed.pathname.split('/').pop() || '');
            if (candidate && !candidate.startsWith('.')) name = candidate;
        }
    } catch {}
    const match = name.match(/\.(png|jpe?g|gif|webp|bmp)$/i);
    const ext = match ? match[0] : (extensionOfType[blob.type] || '');
    const stem = (match ? name.slice(0, -match[0].length) : name).slice(0, 100) || 'image';
    return stem + ext;
}

async function loadKnownTags() {
    try {
        const response = await fetch(`${server}/api/tags`, { headers });
        const data = response.ok ? await response.json().catch(() => []) : [];
        knownTags = Array.isArray(data) ? data : [];
    } catch {
        knownTags = [];
    }
}

// Suggest tags for the word being typed, keeping the ones already typed before it.
tagsInput.addEventListener('input', () => {
    const typed = tagsInput.value.split(',');
    const word = typed.pop().trim().toLowerCase();
    const prior = typed.map(tag => tag.trim()).filter(Boolean);
    const used = new Set(prior.map(tag => tag.toLowerCase()));
    const head = prior.length ? `${prior.join(', ')}, ` : '';
    tagChoices.replaceChildren(...knownTags
        .filter(tag => word && tag.startsWith(word) && !used.has(tag))
        .slice(0, 20)
        .map(tag => new Option(head + tag)));
});

form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!src || !server) return;
    sendButton.disabled = true;
    setStatus('Uploading…');
    try {
        const download = await fetch(src, { credentials: 'include', headers: { Accept: IMAGE_ACCEPT } });
        if (!download.ok) throw new Error(`The image could not be fetched (${download.status})`);
        const blob = await download.blob();
        const body = new FormData();
        body.append('images', blob, fileNameFor(blob));
        for (const tag of tagsInput.value.split(',')) {
            if (tag.trim()) body.append('tags', tag.trim());
        }
        const response = await fetch(`${server}/api/upload`, { method: 'POST', body, headers });
        const result = await response.json().catch(() => ({}));
        if (response.status === 401) {
            settingsButton.hidden = false;
            throw new Error('Imgy refused the password. Check it in the extension settings.');
        }
        if (!response.ok) {
            const skipped = result.skipped?.[0]?.reason;
            throw new Error(result.error || skipped || `Imgy answered ${response.status}`);
        }
        const uploadedName = result.uploaded?.[0]?.filename;
        if (!uploadedName) throw new Error('Unexpected response from Imgy. Check the server address in settings.');
        setStatus(`Uploaded as ${uploadedName}`);
        setTimeout(window.close, 1200);
    } catch (error) {
        setStatus(error.message, true);
        sendButton.disabled = false;
    }
});

settingsButton.addEventListener('click', () => browser.runtime.openOptionsPage());

async function loadConfig() {
    const { server: savedServer = '', password = '' } = await browser.storage.local.get(['server', 'password']);
    server = savedServer;
    headers = password ? { 'X-Imgy-Password': encodeURIComponent(password) } : {};
    if (!src) {
        sendButton.disabled = true;
        setStatus('No image URL was provided.', true);
        return;
    }
    if (server) {
        sendButton.disabled = false;
        settingsButton.hidden = true;
        if (status.classList.contains('error')) setStatus('');
        loadKnownTags();
        return;
    }
    sendButton.disabled = true;
    settingsButton.hidden = false;
    setStatus('Set your Imgy address in the extension settings first.', true);
}

browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && ('server' in changes || 'password' in changes)) loadConfig();
});

if (src) preview.src = src;
loadConfig();
