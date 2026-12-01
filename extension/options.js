// Where the extension sends images, and the password if Imgy has one. Saved once; every upload uses them.
const form = document.getElementById('form');
const serverInput = document.getElementById('server');
const passwordInput = document.getElementById('password');
const status = document.getElementById('status');
const themeButton = document.getElementById('theme');

form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const server = serverInput.value.trim().replace(/\/+$/, '');
    let parsed;
    try { parsed = new URL(server); } catch { parsed = null; }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        status.classList.add('error');
        status.textContent = 'Enter a valid http:// or https:// Imgy address.';
        return;
    }
    const password = passwordInput.value;
    await browser.storage.local.set({ server, password });
    serverInput.value = server;
    status.classList.remove('error');
    const insecureRemote = password && parsed.protocol === 'http:'
        && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== '[::1]';
    status.textContent = insecureRemote ? 'Saved (note: password will be sent over unencrypted HTTP).' : 'Saved.';
    // Imgy reads the password percent-encoded, since a header can't carry every character.
    const headers = password ? { 'X-Imgy-Password': encodeURIComponent(password) } : {};
    let code = 0;
    let isImgy = false;
    try {
        const response = await fetch(`${server}/api/tags`, { headers });
        code = response.status;
        if (code === 200) {
            const data = await response.json().catch(() => null);
            isImgy = Array.isArray(data);
        }
    } catch {}
    if (!isImgy) {
        status.classList.add('error');
        status.textContent = code === 401 ? 'Saved, but Imgy refused the password.'
            : code === 429 ? 'Saved, but Imgy is holding off sign-ins after a wrong password. Save again in a moment.'
            : 'Saved, but Imgy did not answer at that address.';
    }
});

browser.storage.local.get(['server', 'password', 'theme']).then(({ server, password, theme }) => {
    serverInput.value = server || '';
    passwordInput.value = password || '';
    document.documentElement.dataset.theme = theme || 'dark';
    showTheme();
});

function showTheme() {
    const theme = document.documentElement.dataset.theme || 'dark';
    themeButton.textContent = theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme';
}

themeButton.addEventListener('click', async () => {
    const theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    await browser.storage.local.set({ theme });
    showTheme();
});
