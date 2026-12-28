'use strict';

const STUDENT_ROUTE_PATHS = Object.freeze([
    '/pages/student-auth.html',
    '/pages/student-dashboard.html',
    '/pages/quiz.html',
    '/pages/student-result.html'
]);

const STUDENT_ROUTE_SET = new Set(STUDENT_ROUTE_PATHS);

function isAllowedStudentNavigation(targetUrl, examUrl) {
    try {
        const target = new URL(targetUrl);
        const exam = new URL(examUrl);
        return target.origin === exam.origin && STUDENT_ROUTE_SET.has(target.pathname);
    } catch (_) {
        return false;
    }
}

function createWindowOptions({ preloadPath, title }) {
    return {
        width: 1200,
        height: 800,
        minWidth: 900,
        minHeight: 600,
        frame: true,
        titleBarStyle: 'default',
        closable: true,
        minimizable: true,
        maximizable: true,
        resizable: true,
        movable: true,
        skipTaskbar: false,
        show: false,
        autoHideMenuBar: false,
        backgroundColor: '#0f172a',
        title,
        webPreferences: {
            preload: preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            devTools: false,
            webSecurity: true,
            allowRunningInsecureContent: false,
            navigateOnDragDrop: false,
            spellcheck: false
        }
    };
}

module.exports = { STUDENT_ROUTE_PATHS, isAllowedStudentNavigation, createWindowOptions };
