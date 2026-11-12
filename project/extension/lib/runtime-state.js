// Both UI surfaces share one read-only subscription lifecycle.
export function sendRuntimeMessage(chromeApi, message) {
    return new Promise((resolve, reject) => {
        chromeApi.runtime.sendMessage(message, (response) => {
            if (chromeApi.runtime.lastError)
                reject(new Error('通信できません。'));
            else resolve(response);
        });
    });
}

export function observeRuntimeState({
    chromeApi,
    onState,
    onSettingsChange,
    onDispose,
    windowRef = globalThis,
}) {
    const timers = windowRef?.setTimeout ? windowRef : globalThis;
    let generation = 0;
    let disposed = false;
    let timer = null;
    let lastRun = null;
    const pending = new Set();
    function stopTimer() {
        if (timer !== null) timers.clearTimeout?.(timer);
        timer = null;
    }
    async function refresh() {
        if (disposed) return;
        const token = ++generation;
        stopTimer();
        let deadline;
        let cancel;
        try {
            const timeout = new Promise((_, reject) => {
                cancel = () => reject(new Error('状態を確認できません。'));
                pending.add(cancel);
                deadline = timers.setTimeout(cancel, 5000);
            });
            const [saved, state] = await Promise.race([
                Promise.all([
                    chromeApi.storage.local.get('settings'),
                    sendRuntimeMessage(chromeApi, { type: 'GET_RUN_STATE' }),
                ]),
                timeout,
            ]);
            if (disposed || token !== generation) return;
            if (!state?.ok || typeof state.inFlight !== 'boolean')
                throw new Error('状態を確認できません。');
            const next = state.lastRun || null;
            // A revision is comparable only within the same operation.
            if (!(
                next &&
                lastRun &&
                next.operationId === lastRun.operationId &&
                Number.isInteger(next.revision) &&
                Number.isInteger(lastRun.revision) &&
                next.revision < lastRun.revision
            ))
                lastRun = next;
            onState({
                rawSettings: saved.settings,
                lastRun,
                inFlight: state.inFlight,
                known: true,
            });
            if (state.inFlight)
                timer = timers.setTimeout(() => {
                    void refresh();
                }, 250);
        } catch {
            if (!disposed && token === generation)
                onState({ lastRun, inFlight: false, known: false });
        } finally {
            timers.clearTimeout?.(deadline);
            pending.delete(cancel);
        }
    }
    function changed(changes, areaName) {
        if (
            areaName !== 'local' ||
            (!Object.hasOwn(changes, 'settings') &&
                !Object.hasOwn(changes, 'lastRun'))
        )
            return;
        if (Object.hasOwn(changes, 'settings'))
            onSettingsChange?.(changes.settings.newValue);
        void refresh();
    }
    function dispose() {
        if (disposed) return;
        disposed = true;
        generation++;
        stopTimer();
        for (const cancel of pending) cancel();
        chromeApi.storage.onChanged.removeListener(changed);
        windowRef?.removeEventListener?.('pagehide', dispose);
        onDispose?.();
    }
    chromeApi.storage.onChanged.addListener(changed);
    windowRef?.addEventListener?.('pagehide', dispose);
    return { refresh, dispose };
}
