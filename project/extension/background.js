import { validateSettings, settingsEqual } from './lib/settings.js';
import { createJournalStore } from './lib/run-state.js';
import { runSecureClose } from './lib/secure-close.js';

const RUN_KEYS = new Set(['type', 'mode', 'settings', 'initiatorWindowId']);
const ACK_KEYS = new Set(['type', 'operationId']);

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
    return (
        hasOnlyKeys(message, ACK_KEYS) &&
        message.type === 'ACKNOWLEDGE_RECOVERY' &&
        typeof message.operationId === 'string' &&
        message.operationId.length > 0 &&
        message.operationId.length <= 128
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
                .acknowledgeRecovery(message.operationId)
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
                    {
                        browsingData: api.browsingData,
                        windows: api.windows,
                        journal: journalStore,
                    },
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

    return Object.freeze({ listener, isInFlight: () => inFlight });
}

if (globalThis.chrome?.runtime?.onMessage?.addListener) {
    const chromeApi = globalThis.chrome;
    const journal = createJournalStore(chromeApi.storage.local);
    const handler = createBackgroundHandler({ chromeApi, journal });
    chromeApi.runtime.onMessage.addListener(handler.listener);
}
