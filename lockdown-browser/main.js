// ============================================================
// QNA SAFE BROWSER — main process
// ============================================================

const { app, BrowserWindow, session, dialog, Menu, ipcMain } = require('electron');
const path = require('path');
const { isAllowedStudentNavigation, createWindowOptions } = require('./desktop-policy');
const { createExitController } = require('./exit-controller');

// ─── DEV MODE FLAG ──────────────────────────────────────────
// Development uses a local test server. Set QNA_EXAM_URL to select its port.
const DEV_MODE = process.argv.includes('--dev');

// The packaged app starts directly on the student exam entry page.
const EXAM_URL = DEV_MODE
    ? (process.env.QNA_EXAM_URL || 'http://127.0.0.1:44173/pages/student-auth.html')
    : 'https://qnacopa.vercel.app/pages/student-auth.html';
const CUSTOM_USER_AGENT = 'QnaCopa-Safe-Browser-v1';
const APP_TITLE = 'QNA Safe Browser';

// ─── AUTO-UPDATER (Ready to enable) ─────────────────────────
// Uncomment the lines below when you set up GitHub Releases:
//
// const { autoUpdater } = require('electron-updater');
// autoUpdater.autoDownload = true;
// autoUpdater.autoInstallOnAppQuit = true;

// ─── PREVENT MULTIPLE INSTANCES ─────────────────────────────
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
    app.quit();
}

let mainWindow = null;
let exitController = null;

// ─── REMOVE APPLICATION MENU ────────────────────────────────
Menu.setApplicationMenu(null);

// ─── CREATE A NORMAL WINDOWS APPLICATION WINDOW ────────────
function createExamWindow() {
    mainWindow = new BrowserWindow(createWindowOptions({
        preloadPath: path.join(__dirname, 'preload.js'),
        title: DEV_MODE ? APP_TITLE + ' [DEV]' : APP_TITLE
    }));

    exitController = createExitController({
        showPrompt: () => dialog.showMessageBox(mainWindow, {
            type: 'question',
            buttons: ['Keep QNA Open', 'Exit QNA Safe Browser'],
            defaultId: 0,
            cancelId: 0,
            title: 'Exit QNA Safe Browser?',
            message: 'Do you want to close QNA Safe Browser?',
            detail: 'Any answer that has not reached the server may not be saved.',
            noLink: true
        }),
        closeWindow: () => {
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
        }
    });

    // ─── SET CUSTOM USER-AGENT ──────────────────────────────
    mainWindow.webContents.setUserAgent(CUSTOM_USER_AGENT);

    mainWindow.loadURL(EXAM_URL);

    // Show window when page is ready (prevents white flash)
    mainWindow.webContents.once('did-finish-load', function () {
        mainWindow.show();

        // Open DevTools call removed as per user request
        if (DEV_MODE) {
            console.log('\n  🔧 DEV MODE ACTIVE — normal window behavior; server authorization remains active\n');
        }

        // Auto-updater check (uncomment when ready)
        // autoUpdater.checkForUpdatesAndNotify();
    });

    // ─── ALLOW ONLY REQUIRED STUDENT ROUTES ─────────────────
    mainWindow.webContents.on('will-navigate', function (event, url) {
        if (!isAllowedStudentNavigation(url, EXAM_URL)) {
            event.preventDefault();
        }
    });

    mainWindow.webContents.on('will-redirect', function (event, url) {
        if (!isAllowedStudentNavigation(url, EXAM_URL)) event.preventDefault();
    });

    // Block new window/tab (window.open, target="_blank")
    mainWindow.webContents.setWindowOpenHandler(function () {
        return { action: 'deny' };
    });

    // ─── BLOCK RIGHT-CLICK CONTEXT MENU ─────────────────────
    mainWindow.webContents.on('context-menu', function (event) {
        event.preventDefault();
    });

    // ─── ONE ASYNC EXIT FLOW FOR BUTTON AND TITLE BAR ───────
    mainWindow.on('close', function (event) {
        if (exitController.isExitConfirmed()) return;
        event.preventDefault();
        void exitController.requestExit().then(result => {
            if (!result.ok) console.error('Exit confirmation could not be displayed.');
        });
    });

    mainWindow.on('closed', function () { mainWindow = null; });

    // Handle crashed renderer
    mainWindow.webContents.on('render-process-gone', function (event, details) {
        console.error('Renderer stopped:', details.reason);
        if (mainWindow && !mainWindow.isDestroyed()) {
            dialog.showErrorBox('QNA Safe Browser Error', 'The page stopped responding. You can reload it with Ctrl+R or close the app with the window controls.');
        }
    });
}

// ─── BLOCK EXTERNAL PROTOCOL REQUESTS ───────────────────────
function setupSessionSecurity() {
    // Block requests to non-exam domains
    var examOrigin = new URL(EXAM_URL).origin;

    session.defaultSession.webRequest.onBeforeRequest(function (details, callback) {
        if (DEV_MODE) {
            callback({ cancel: false });
            return;
        }

        var requestUrl = details.url;
        var parsed;
        try { parsed = new URL(requestUrl); } catch (_) {
            callback({ cancel: true });
            return;
        }
        var examOrigin = new URL(EXAM_URL).origin;

        // Allow data URIs, blob URIs, and same-origin requests
        if (requestUrl.startsWith('data:') ||
            requestUrl.startsWith('blob:') ||
            (parsed.protocol === 'https:' && parsed.origin === examOrigin)) {
            callback({ cancel: false });
            return;
        }

        // Allow CDN resources (fonts, Supabase, Tailwind, Lucide, etc.)
        var allowedDomains = [
            'fonts.googleapis.com',
            'fonts.gstatic.com',
            'cdn.jsdelivr.net',
            'cdn.tailwindcss.com',
            'unpkg.com',
            'supabase.co',
            'supabase.in',
            'vercel.app',
            'vercel-scripts.com',
            'vercel-insights.com'
        ];

        var isAllowed = parsed.protocol === 'https:' && allowedDomains.some(function (domain) {
            return parsed.hostname === domain || parsed.hostname.endsWith('.' + domain);
        });

        callback({ cancel: !isAllowed });
    });

    // The remote exam page has no need for browser permissions such as camera,
    // microphone, geolocation or notifications. Deny by default.
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);

    // Compatibility markers only; server authorization must come from signed
    // student sessions and exam checks, not from a client-controlled marker.
    session.defaultSession.webRequest.onBeforeSendHeaders(function (details, callback) {
        details.requestHeaders['User-Agent'] = CUSTOM_USER_AGENT;
        details.requestHeaders['X-QNA-Exam-Client'] = 'windows-electron';
        callback({ cancel: false, requestHeaders: details.requestHeaders });
    });
}

// ─── IPC: VISIBLE EXIT CONTROL ──────────────────────────────
ipcMain.handle('request-exit', async function (event) {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
        return { ok: false, exited: false, reason: 'window-unavailable' };
    }
    return exitController.requestExit();
});

// ─── APP LIFECYCLE ──────────────────────────────────────────
app.whenReady().then(function () {
    setupSessionSecurity();
    createExamWindow();
});

app.on('window-all-closed', function () {
    app.quit();
});

// ─── AUTO-UPDATER EVENTS (Uncomment when ready) ─────────────
// autoUpdater.on('update-available', function (info) {
//     dialog.showMessageBox(mainWindow, {
//         type: 'info',
//         title: 'Update Available',
//         message: 'A new version (' + info.version + ') is being downloaded...'
//     });
// });
//
// autoUpdater.on('update-downloaded', function () {
//     var response = dialog.showMessageBoxSync(mainWindow, {
//         type: 'info',
//         buttons: ['Restart Now', 'Later'],
//         title: 'Update Ready',
//         message: 'A new version has been downloaded. Restart to apply the update?'
//     });
//     if (response === 0) {
//         autoUpdater.quitAndInstall();
//     }
// });
//
// autoUpdater.on('error', function (err) {
//     console.error('Auto-update error:', err);
// });
