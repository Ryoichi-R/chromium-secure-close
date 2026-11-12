function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function createStorageArea(initial = {}, onChanged = createEvent()) {
    const state = clone(initial);
    return {
        async get(keys) {
            if (typeof keys === 'string') return { [keys]: clone(state[keys]) };
            if (Array.isArray(keys))
                return Object.fromEntries(
                    keys.map((key) => [key, clone(state[key])]),
                );
            return clone(state);
        },
        async set(values) {
            const changes = {};
            for (const [key, value] of Object.entries(values)) {
                if (JSON.stringify(state[key]) !== JSON.stringify(value))
                    changes[key] = {
                        oldValue: clone(state[key]),
                        newValue: clone(value),
                    };
            }
            Object.assign(state, clone(values));
            if (Object.keys(changes).length) onChanged.emit(changes, 'local');
        },
        snapshot() {
            return clone(state);
        },
    };
}

export function createFakeChrome({
    initialStorage = {},
    windows = [],
    removeWindow = null,
    removeBrowsingData = async () => undefined,
    currentWindowId = 1,
    openOptionsPage = null,
} = {}) {
    const onChanged = createEvent();
    const storageLocal = createStorageArea(initialStorage, onChanged);
    let windowList = windows.map((window) => ({ ...window }));
    let listener = null;
    const removed = [];
    const chromeApi = {
        runtime: {
            id: 'fake-extension-id',
            lastError: null,
            onMessage: {
                addListener(callback) {
                    listener = callback;
                },
            },
            sendMessage(message, callback) {
                if (!listener) {
                    if (message.type === 'GET_RUN_STATE') {
                        void storageLocal.get('lastRun').then((saved) =>
                            callback({
                                ok: true,
                                inFlight: false,
                                lastRun: saved.lastRun || null,
                            }),
                        );
                        return true;
                    }
                    throw new Error('No runtime listener');
                }
                const sender = { id: 'fake-extension-id' };
                let responded = false;
                const result = listener(message, sender, (value) => {
                    responded = true;
                    callback?.(value);
                });
                if (result !== true && !responded && callback)
                    callback(undefined);
                return result;
            },
            openOptionsPage: openOptionsPage || (() => Promise.resolve()),
        },
        storage: { local: storageLocal, onChanged },
        browsingData: {
            remove(options, dataTypes) {
                return removeBrowsingData(options, dataTypes);
            },
        },
        windows: {
            async getAll() {
                return windowList.map((window) => ({ ...window }));
            },
            async getCurrent() {
                return (
                    windowList.find(
                        (window) => window.id === currentWindowId,
                    ) || { id: currentWindowId, type: 'normal' }
                );
            },
            remove(id) {
                removed.push(id);
                if (removeWindow)
                    return removeWindow(id, {
                        windowList,
                        setWindows: (next) => {
                            windowList = next;
                        },
                    });
                windowList = windowList.filter((window) => window.id !== id);
                return Promise.resolve();
            },
        },
        action: { setBadgeText: async () => undefined },
    };
    return {
        chromeApi,
        storage: storageLocal,
        getWindows: () => windowList.map((window) => ({ ...window })),
        setWindows: (next) => {
            windowList = next.map((window) => ({ ...window }));
        },
        removed,
    };
}

export function createEvent() {
    const listeners = new Set();
    return {
        addListener: (callback) => listeners.add(callback),
        removeListener: (callback) => listeners.delete(callback),
        emit: (...args) => {
            for (const callback of [...listeners]) callback(...args);
        },
        size: () => listeners.size,
    };
}
