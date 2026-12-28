const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    STUDENT_ROUTE_PATHS,
    isAllowedStudentNavigation,
    createWindowOptions
} = require('../lockdown-browser/desktop-policy');
const { createExitController } = require('../lockdown-browser/exit-controller');

test('only explicit same-origin student routes are allowed in the exam window', () => {
    const origin = 'https://exam.example.invalid';

    for (const route of STUDENT_ROUTE_PATHS) {
        assert.equal(isAllowedStudentNavigation(`${origin}${route}?test=SYN001`, `${origin}/pages/student-auth.html`), true);
    }

    assert.equal(isAllowedStudentNavigation(`${origin}/pages/landing.html`, `${origin}/pages/student-auth.html`), false);
    assert.equal(isAllowedStudentNavigation(`${origin}/pages/admin-login.html`, `${origin}/pages/student-auth.html`), false);
    assert.equal(isAllowedStudentNavigation('https://other.example.invalid/pages/quiz.html', `${origin}/pages/student-auth.html`), false);
    assert.equal(isAllowedStudentNavigation('javascript:alert(1)', `${origin}/pages/student-auth.html`), false);
});

test('exam window has normal Windows controls and no containment modes', () => {
    const options = createWindowOptions({ preloadPath: 'preload.js', title: 'QNA Safe Browser' });

    assert.equal(options.frame, true);
    assert.equal(options.closable, true);
    assert.equal(options.minimizable, true);
    assert.equal(options.maximizable, true);
    assert.equal(options.resizable, true);
    assert.equal(options.movable, true);
    assert.equal(options.skipTaskbar, false);
    assert.equal(Object.hasOwn(options, 'kiosk'), false);
    assert.equal(Object.hasOwn(options, 'alwaysOnTop'), false);
    assert.equal(Object.hasOwn(options, 'fullscreen'), false);
    assert.equal(options.webPreferences.contextIsolation, true);
    assert.equal(options.webPreferences.nodeIntegration, false);
    assert.equal(options.webPreferences.sandbox, true);
});

test('Cancel leaves the app open and resets the single exit prompt', async () => {
    let prompts = 0;
    let closes = 0;
    const controller = createExitController({
        showPrompt: async () => { prompts += 1; return { response: 0 }; },
        closeWindow: () => { closes += 1; }
    });

    assert.deepEqual(await controller.requestExit(), { ok: true, exited: false, cancelled: true });
    assert.equal(controller.isExitConfirmed(), false);
    assert.equal(closes, 0);
    await controller.requestExit();
    assert.equal(prompts, 2);
    assert.equal(closes, 0);
});

test('Exit closes exactly once and subsequent close events are allowed', async () => {
    let prompts = 0;
    let closes = 0;
    const controller = createExitController({
        showPrompt: async () => { prompts += 1; return { response: 1 }; },
        closeWindow: () => { closes += 1; }
    });

    assert.deepEqual(await controller.requestExit(), { ok: true, exited: true });
    assert.equal(controller.isExitConfirmed(), true);
    assert.equal(await controller.requestExit().then(result => result.exited), true);
    assert.equal(prompts, 1);
    assert.equal(closes, 1);
});

test('concurrent exit requests share one prompt', async () => {
    let prompts = 0;
    let resolvePrompt;
    const controller = createExitController({
        showPrompt: () => {
            prompts += 1;
            return new Promise(resolve => { resolvePrompt = resolve; });
        },
        closeWindow: () => assert.fail('Cancel must not close the window')
    });

    const first = controller.requestExit();
    const second = controller.requestExit();
    await Promise.resolve();
    resolvePrompt({ response: 0 });
    assert.deepEqual(await first, { ok: true, exited: false, cancelled: true });
    assert.deepEqual(await second, { ok: true, exited: false, cancelled: true });
    assert.equal(prompts, 1);
});

test('confirmation failures return an explicit error and keep the app open', async () => {
    let closes = 0;
    const controller = createExitController({
        showPrompt: async () => { throw new Error('dialog failed'); },
        closeWindow: () => { closes += 1; }
    });

    assert.deepEqual(await controller.requestExit(), {
        ok: false,
        exited: false,
        reason: 'confirmation-unavailable'
    });
    assert.equal(closes, 0);
});
