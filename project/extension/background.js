import { validateSettings, settingsEqual } from './lib/settings.js';
import { createJournalStore, hasValidOperationId } from './lib/run-state.js';
import { runSecureClose, verifyClosedWindows } from './lib/secure-close.js';

const RUN_KEYS = new Set(['type', 'mode', 'settings', 'initiatorWindowId']);
const ACK_KEYS = new Set(['type', 'operationId']);
const DAMAGED_ACK_KEYS = new Set(['type', 'snapshot']);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value, keys) {
    return (
        isPlainObject(value) && Object.keys(value).every((key) => keys.has(key))
    );
}

function isValidRunMessage(message) {
    if (!hasOnlyKeys(message, RUN_KEYS)) return false;
    if (message.type !== 'RUN_SECURE_CLOSE') return false;
    if (!['delete_only', 'delete_and_close'].includes(message.mode))
        return false;
    if (!isPlainObject(message.settings)) return false;
    if (message.mode === 'delete_only')
        return message.initiatorWindowId === null;
    return (
        Number.isInteger(message.initiatorWindowId) &&
        message.initiatorWindowId >= 0
    );
}

function isValidAckMessage(message) {
    if (message?.type === 'ACKNOWLEDGE_DAMAGED_RECOVERY') {
        return (
            hasOnlyKeys(message, DAMAGED_ACK_KEYS) &&
            typeof message.snapshot === 'string'
        );
    }
    return (
        hasOnlyKeys(message, ACK_KEYS) &&
        message.type === 'ACKNOWLEDGE_RECOVERY' &&
        hasValidOperationId(message.operationId)
    );
}

function safeSend(sendResponse, payload) {
    try {
        sendResponse(payload);
    } catch {
        // The last Chrome window may close the message channel before the response.
    }
}

export function createBackgroundHandler({ chromeApi, journal, clock } = {}) {
    const api = chromeApi || globalThis.chrome;
    const journalStore = journal || createJournalStore(api.storage.local);
    let inFlight = false;
    let observedOperationId = null;
    const closeApi = {
        browsingData: api.browsingData,
        windows: api.windows,
        journal: journalStore,
        async observeClose(operationId) {
            observedOperationId = operationId;
            // Session storage survives worker restarts, but window IDs expire
            // on browser restart. Chrome 96–101 can observe within this worker.
            if (api.storage.session) {
                try {
                    await api.storage.session.set({
                        observedOperationId: operationId,
                    });
                } catch {
                    // The in-memory observer remains available.
                }
            }
        },
    };

    async function onWindowRemoved(windowId) {
        let operationId = observedOperationId;
        if (!operationId && api.storage.session) {
            const saved = await api.storage.session.get('observedOperationId');
            operationId = saved.observedOperationId;
        }
        if (operationId)
            await verifyClosedWindows(closeApi, operationId, clock, windowId);
    }

    const listener = (message, sender, sendResponse) => {
        if (!sender || sender.id !== api.runtime.id) {
            safeSend(sendResponse, { ok: false, code: 'INVALID_REQUEST' });
            return false;
        }
        if (
            hasOnlyKeys(message, new Set(['type'])) &&
            message.type === 'GET_RUN_STATE'
        ) {
            void journalStore
                .readLastRun()
                .then((lastRun) =>
                    safeSend(sendResponse, { ok: true, inFlight, lastRun }),
                )
                .catch(() =>
                    safeSend(sendResponse, {
                        ok: false,
                        code: 'JOURNAL_FAILED',
                    }),
                );
            return true;
        }
        if (isValidAckMessage(message)) {
            if (inFlight) {
                safeSend(sendResponse, { ok: false, code: 'BUSY' });
                return false;
            }
            void journalStore
                .acknowledgeRecovery(message.operationId, message.snapshot)
                .then((result) =>
                    safeSend(
                        sendResponse,
                        result.ok
                            ? result
                            : {
                                  ok: false,
                                  code: result.code,
                                  lastRun: result.lastRun,
                              },
                    ),
                )
                .catch((error) =>
                    safeSend(sendResponse, {
                        ok: false,
                        code: 'JOURNAL_FAILED',
                        message: String(error?.message || error),
                    }),
                );
            return true;
        }
        if (!isValidRunMessage(message)) {
            safeSend(sendResponse, { ok: false, code: 'INVALID_REQUEST' });
            return false;
        }
        if (inFlight) {
            safeSend(sendResponse, { ok: false, code: 'BUSY' });
            return false;
        }
        inFlight = true;
        void (async () => {
            try {
                const requested = validateSettings(message.settings);
                if (!requested.ok)
                    return { ok: false, code: 'SETTINGS_INVALID' };
                let saved;
                try {
                    saved = await api.storage.local.get('settings');
                } catch {
                    return { ok: false, code: 'SETTINGS_READ_FAILED' };
                }
                const stored = validateSettings(saved.settings);
                if (!stored.ok) return { ok: false, code: 'SETTINGS_INVALID' };
                if (!settingsEqual(requested.settings, stored.settings))
                    return { ok: false, code: 'SETTINGS_CHANGED' };
                return await runSecureClose(
                    closeApi,
                    { ...message, settings: requested.settings },
                    clock,
                );
            } catch {
                return { ok: false, code: 'UNEXPECTED_ERROR' };
            } finally {
                inFlight = false;
            }
        })().then((result) => safeSend(sendResponse, result));
        return true;
    };

    return Object.freeze({
        listener,
        onWindowRemoved,
        isInFlight: () => inFlight,
    });
}

if (globalThis.chrome?.runtime?.onMessage?.addListener) {
    const chromeApi = globalThis.chrome;
    const journal = createJournalStore(chromeApi.storage.local);
    const handler = createBackgroundHandler({ chromeApi, journal });
    chromeApi.runtime.onMessage.addListener(handler.listener);
    chromeApi.windows.onRemoved.addListener((windowId) => {
        // Leave the last observed state intact if storage becomes unavailable.
        void handler.onWindowRemoved(windowId).catch(() => {});
    });
}
