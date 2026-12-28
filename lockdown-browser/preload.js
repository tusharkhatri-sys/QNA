'use strict';

const { contextBridge, ipcRenderer } = require('electron');

async function requestExit() {
    return ipcRenderer.invoke('request-exit');
}

contextBridge.exposeInMainWorld('qnaBrowser', Object.freeze({
    requestExit,
    // Keep the previous name for existing student pages while routing it
    // through the same confirmation flow.
    closeApp: requestExit
}));

function installExitControl() {
    if (!document.body || document.getElementById('qna-safe-browser-exit-control')) return;

    const button = document.createElement('button');
    button.id = 'qna-safe-browser-exit-control';
    button.type = 'button';
    button.textContent = 'Exit QNA Safe Browser';
    button.setAttribute('aria-label', 'Exit QNA Safe Browser');
    button.style.cssText = [
        'position:fixed', 'top:12px', 'right:12px', 'z-index:2147483647',
        'padding:8px 12px', 'border:1px solid rgba(255,255,255,.25)',
        'border-radius:8px', 'background:#172033', 'color:#fff',
        'font:600 12px/1.2 Segoe UI, sans-serif', 'cursor:pointer',
        'box-shadow:0 2px 10px rgba(0,0,0,.22)'
    ].join(';');

    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.style.cssText = [
        'position:fixed', 'top:48px', 'right:12px', 'z-index:2147483647',
        'max-width:260px', 'padding:6px 8px', 'border-radius:6px',
        'background:#7f1d1d', 'color:#fff', 'font:12px/1.4 Segoe UI, sans-serif',
        'display:none'
    ].join(';');

    button.addEventListener('click', async function () {
        button.disabled = true;
        status.style.display = 'none';
        try {
            const result = await requestExit();
            if (!result || !result.ok) {
                status.textContent = 'Exit confirmation is unavailable. Use the window close button or Windows Task Manager.';
                status.style.display = 'block';
            }
        } catch (_) {
            status.textContent = 'Exit confirmation is unavailable. Use the window close button or Windows Task Manager.';
            status.style.display = 'block';
        } finally {
            button.disabled = false;
        }
    });

    document.body.append(button, status);
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', installExitControl, { once: true });
} else {
    installExitControl();
}

window.addEventListener('contextmenu', function (event) {
    event.preventDefault();
    event.stopPropagation();
}, true);

// Keep renderer-level protection for developer tools and content export.
// Window switching, refresh, and operating-system recovery shortcuts remain available.
window.addEventListener('keydown', function (event) {
    const key = String(event.key || '').toLowerCase();
    if (key === 'f12' ||
        (event.ctrlKey && event.shiftKey && ['i', 'j', 'c'].includes(key)) ||
        (event.ctrlKey && ['u', 's', 'p'].includes(key))) {
        event.preventDefault();
    }
}, true);

window.addEventListener('dragover', function (event) {
    event.preventDefault();
    event.stopPropagation();
}, true);

window.addEventListener('drop', function (event) {
    event.preventDefault();
    event.stopPropagation();
}, true);
