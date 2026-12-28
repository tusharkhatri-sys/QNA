'use strict';

function createExitController({ showPrompt, closeWindow }) {
    let promptPromise = null;
    let exitConfirmed = false;

    async function requestExit() {
        if (exitConfirmed) return { ok: true, exited: true };
        if (promptPromise) return promptPromise;

        promptPromise = Promise.resolve()
            .then(() => showPrompt())
            .then(result => {
                const response = typeof result === 'number' ? result : result?.response;
                if (response !== 1) return { ok: true, exited: false, cancelled: true };

                exitConfirmed = true;
                closeWindow();
                return { ok: true, exited: true };
            })
            .catch(() => ({ ok: false, exited: false, reason: 'confirmation-unavailable' }))
            .finally(() => {
                promptPromise = null;
            });

        return promptPromise;
    }

    return Object.freeze({
        requestExit,
        isExitConfirmed: () => exitConfirmed
    });
}

module.exports = { createExitController };
