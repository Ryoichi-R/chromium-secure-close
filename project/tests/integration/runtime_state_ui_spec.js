import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPopupController } from '../../extension/popup/popup.js';
import { createOptionsController } from '../../extension/options/options.js';
import { createBackgroundHandler } from '../../extension/background.js';
import { buildRemovalPlan } from '../../extension/lib/cleaner.js';
import {
    normalizeSettings,
    applyPreset,
} from '../../extension/lib/settings.js';
import { createFakeChrome } from '../support/fake-chrome.js';
import {
    createPopupDocument,
    createOptionsDocument,
} from '../support/fake-dom.js';

const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
};
const responseFor = (handler, message) =>
    new Promise((resolve) =>
        handler.listener(message, { id: 'fake-extension-id' }, resolve),
    );
const run = (settings) => ({
    type: 'RUN_SECURE_CLOSE',
    mode: 'delete_only',
    initiatorWindowId: null,
    settings,
});
const disposables = [];
afterEach(() => {
    for (const c of disposables.splice(0)) c.dispose?.();
    vi.useRealTimers();
});
function popup(fake) {
    const document = createPopupDocument();
    const controller = createPopupController({
        document,
        chromeApi: fake.chromeApi,
        windowRef: globalThis,
    });
    disposables.push(controller);
    return { document, controller };
}
function attach(fake) {
    const handler = createBackgroundHandler({ chromeApi: fake.chromeApi });
    fake.chromeApi.runtime.onMessage.addListener(handler.listener);
    return handler;
}

describe('reliability regressions', () => {
    it('clears the previous mode if preparing its replacement fails', async () => {
        const fake = createFakeChrome();
        attach(fake);
        const { document, controller } = popup(fake);
        await controller.load();
        await controller.requestRun('delete_and_close');
        const confirm = document.getElementById('confirm-run');
        expect(confirm.hidden).toBe(false);
        vi.spyOn(fake.storage, 'get').mockRejectedValueOnce(
            new Error('read failed'),
        );
        await controller.requestRun('delete_only');
        expect(confirm.hidden).toBe(true);
        confirm.dispatchEvent({ type: 'click' });
        await flush();
        expect(fake.storage.snapshot().lastRun).toBeUndefined();
        await controller.requestRun('delete_only');
        confirm.dispatchEvent({ type: 'click' });
        await new Promise((resolve) => setImmediate(resolve));
        expect(fake.storage.snapshot().lastRun).toMatchObject({
            status: 'ok',
            closeRequested: false,
        });
    });

    it('blocks damaged journals until the displayed record is acknowledged', async () => {
        const damaged = { status: 'deleting' };
        const fake = createFakeChrome({ initialStorage: { lastRun: damaged } });
        const handler = attach(fake);
        const { document, controller } = popup(fake);
        await controller.load();
        expect(
            document.getElementById('reason-list').children[0].textContent,
        ).toContain('操作ID');
        expect(document.getElementById('run-delete').disabled).toBe(true);
        await fake.storage.set({ lastRun: { ...damaged, revision: 7 } });
        const stale = await responseFor(handler, {
            type: 'ACKNOWLEDGE_DAMAGED_RECOVERY',
            snapshot: JSON.stringify(damaged),
        });
        expect(stale.code).toBe('STALE_OPERATION');
        await controller.load();
        document.getElementById('acknowledge').dispatchEvent({ type: 'click' });
        await new Promise((resolve) => setImmediate(resolve));
        expect(fake.storage.snapshot().lastRun).toMatchObject({
            status: 'interrupted_unknown',
            revision: 8,
        });
        expect(document.getElementById('run-delete').disabled).toBe(false);
    });

    it('refuses previously stored wildcard protection and keeps exact repairs', async () => {
        const settings = normalizeSettings();
        settings.preservedOrigins = ['https://%2A.test', 'https://keep.test'];
        const fake = createFakeChrome({ initialStorage: { settings } });
        const handler = attach(fake);
        expect((await responseFor(handler, run(settings))).code).toBe(
            'SETTINGS_INVALID',
        );
        expect(fake.storage.snapshot().lastRun).toBeUndefined();
        const { c, document } = options(fake, () => true);
        await c.load();
        expect(document.getElementById('repair-origins').value).toBe(
            'https://keep.test',
        );
        await c.repair();
        expect(fake.storage.snapshot().settings.preservedOrigins).toEqual([
            'https://keep.test',
        ]);
    });
    it('requires a new click when the displayed scope or confirmation setting is stale', async () => {
        const displayed = applyPreset(normalizeSettings(), 'safe');
        const saved = {
            ...applyPreset(displayed, 'complete'),
            confirmBeforeRun: false,
        };
        const remove = vi.fn();
        const fake = createFakeChrome({
            initialStorage: { settings: displayed },
            removeBrowsingData: remove,
        });
        attach(fake);
        const { document, controller } = popup(fake);
        await controller.load();
        // Delay the settings event until after the popup reads the new persisted value.
        const event = vi
            .spyOn(fake.chromeApi.storage.onChanged, 'emit')
            .mockImplementationOnce(() => {});
        await fake.storage.set({ settings: saved });
        event.mockRestore();
        expect(document.getElementById('confirm-before-run').checked).toBe(
            true,
        );
        await controller.requestRun('delete_only');
        expect(remove).not.toHaveBeenCalled();
        expect(fake.storage.snapshot().lastRun).toBeUndefined();
        expect(document.getElementById('confirm-run').hidden).toBe(true);
        expect(document.getElementById('confirm-before-run').checked).toBe(
            false,
        );
        expect(document.getElementById('preset-label').textContent).toContain(
            '完全',
        );
        expect(document.getElementById('message').textContent).toContain(
            'もう一度',
        );
        await controller.requestRun('delete_only');
        expect(remove).toHaveBeenCalledTimes(1);
    });

    it.each([
        'sinceMode',
        'confirmBeforeRun',
        'dataTypes',
        'cookies',
        'indexedDB',
    ])(
        'blocks an incomplete v2 setting (%s) before journaling or removal',
        async (field) => {
            const valid = normalizeSettings({
                sinceMode: 'hour',
                confirmBeforeRun: false,
            });
            const damaged = structuredClone(valid);
            if (field in damaged) delete damaged[field];
            else delete damaged.dataTypes[field];
            const remove = vi.fn();
            const fake = createFakeChrome({
                initialStorage: { settings: damaged },
                removeBrowsingData: remove,
            });
            const handler = attach(fake);
            expect(await responseFor(handler, run(valid))).toMatchObject({
                code: 'SETTINGS_INVALID',
            });
            expect(() => buildRemovalPlan(damaged)).toThrow();
            expect(fake.storage.snapshot()).toEqual({ settings: damaged });
            expect(remove).not.toHaveBeenCalled();
        },
    );

    it('invalidates a visible confirmation immediately on a preset change', async () => {
        const fake = createFakeChrome();
        attach(fake);
        const sent = vi.spyOn(fake.chromeApi.runtime, 'sendMessage');
        const { document, controller } = popup(fake);
        await controller.load();
        await controller.requestRun('delete_only');
        expect(document.getElementById('confirm-run').hidden).toBe(false);
        document
            .querySelectorAll('[data-preset]')[0]
            .dispatchEvent({ type: 'click' });
        expect(document.getElementById('confirm-run').hidden).toBe(true);
        document.getElementById('confirm-run').dispatchEvent({ type: 'click' });
        await flush();
        expect(
            sent.mock.calls.filter(([m]) => m.type === 'RUN_SECURE_CLOSE'),
        ).toHaveLength(0);
    });
    it('removes clicked origins rather than shifted row indices', async () => {
        const fake = createFakeChrome({
            initialStorage: {
                settings: {
                    preservedOrigins: [
                        'https://a.example',
                        'https://b.example',
                        'https://c.example',
                    ],
                },
            },
        });
        attach(fake);
        const document = createOptionsDocument();
        const c = createOptionsController({
            document,
            chromeApi: fake.chromeApi,
        });
        disposables.push(c);
        await c.load();
        const rows = [...document.getElementById('origin-list').children];
        rows[0].children[0].dispatchEvent({ type: 'click' });
        rows[1].children[0].dispatchEvent({ type: 'click' });
        await new Promise((resolve) => setImmediate(resolve));
        expect(fake.storage.snapshot().settings.preservedOrigins).toEqual([
            'https://c.example',
        ]);
    });
    it.each([
        null,
        'bad',
        [123],
        ['https://keep.example', 'invalid'],
        Array.from({ length: 101 }, (_, i) => `https://s${i}.example`),
    ])(
        'rejects invalid preserved origins without side effects (%j)',
        async (preservedOrigins) => {
            const remove = vi.fn();
            const settings = { ...normalizeSettings(), preservedOrigins };
            const fake = createFakeChrome({
                initialStorage: {
                    settings,
                    lastRun: { status: 'ok', operationId: 'old' },
                },
                removeBrowsingData: remove,
            });
            const handler = attach(fake);
            const before = fake.storage.snapshot();
            expect(await responseFor(handler, run(settings))).toMatchObject({
                ok: false,
                code: 'SETTINGS_INVALID',
            });
            expect(remove).not.toHaveBeenCalled();
            expect(fake.removed).toEqual([]);
            expect(fake.storage.snapshot()).toEqual(before);
            expect(() => buildRemovalPlan(settings)).toThrow();
        },
    );
    it('rejects a stale confirmation at the background boundary', async () => {
        const old = normalizeSettings();
        const saved = applyPreset(old, 'safe');
        const remove = vi.fn();
        const fake = createFakeChrome({
            initialStorage: { settings: saved },
            removeBrowsingData: remove,
        });
        expect(await responseFor(attach(fake), run(old))).toMatchObject({
            code: 'SETTINGS_CHANGED',
        });
        expect(remove).not.toHaveBeenCalled();
        expect(fake.storage.snapshot().lastRun).toBeUndefined();
    });
    it('does not overwrite invalid stored settings through an ordinary options save', async () => {
        const settings = { ...normalizeSettings(), preservedOrigins: null };
        const fake = createFakeChrome({ initialStorage: { settings } });
        attach(fake);
        const c = createOptionsController({
            document: createOptionsDocument(),
            chromeApi: fake.chromeApi,
        });
        disposables.push(c);
        await c.load();
        await c.save({ sinceMode: 'week' });
        expect(fake.storage.snapshot().settings).toEqual(settings);
    });
    it('distinguishes an active run and updates a reopened popup after completion', async () => {
        vi.useFakeTimers();
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const fake = createFakeChrome({ removeBrowsingData: () => gate });
        const handler = attach(fake);
        const running = responseFor(handler, run(normalizeSettings()));
        await flush();
        const { document, controller } = popup(fake);
        await controller.load();
        expect(document.getElementById('status-label').textContent).toContain(
            '処理中',
        );
        expect(document.getElementById('acknowledge').hidden).toBe(true);
        release();
        await running;
        await flush();
        await vi.advanceTimersByTimeAsync(500);
        expect(document.getElementById('status-label').textContent).toBe(
            '完了',
        );
        expect(document.getElementById('run-delete').disabled).toBe(false);
    });
});

import { observeRuntimeState } from '../../extension/lib/runtime-state.js';
import { createJournalStore } from '../../extension/lib/run-state.js';
import { runSecureClose } from '../../extension/lib/secure-close.js';

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((a, b) => {
        resolve = a;
        reject = b;
    });
    return { promise, resolve, reject };
}
function options(fake, confirm = () => true) {
    const document = createOptionsDocument();
    const c = createOptionsController({
        document,
        chromeApi: fake.chromeApi,
        windowRef: { ...globalThis, setTimeout, clearTimeout, confirm },
    });
    disposables.push(c);
    return { document, c };
}

describe('execution boundaries', () => {
    it('rejects invalid saved settings even with a valid request, including direct runtime calls', async () => {
        const remove = vi.fn();
        const fake = createFakeChrome({
            initialStorage: { settings: { preservedOrigins: null } },
            removeBrowsingData: remove,
        });
        const handler = attach(fake);
        expect(
            await responseFor(handler, run(normalizeSettings())),
        ).toMatchObject({ code: 'SETTINGS_INVALID' });
        expect(
            await runSecureClose(
                {
                    browsingData: fake.chromeApi.browsingData,
                    windows: fake.chromeApi.windows,
                    journal: createJournalStore(fake.storage),
                },
                run({ preservedOrigins: null }),
            ),
        ).toMatchObject({ code: 'SETTINGS_INVALID' });
        expect(remove).not.toHaveBeenCalled();
        expect(fake.storage.snapshot().lastRun).toBeUndefined();
    });
    it('locks before async validation, releases after read failure, and compares effective values', async () => {
        const fake = createFakeChrome();
        const handler = attach(fake);
        const get = fake.storage.get;
        const gate = deferred();
        fake.storage.get = () => gate.promise;
        const first = responseFor(handler, run({}));
        expect(await responseFor(handler, run({}))).toMatchObject({
            code: 'BUSY',
        });
        gate.reject(new Error('read failed'));
        expect(await first).toMatchObject({ code: 'SETTINGS_READ_FAILED' });
        expect(handler.isInFlight()).toBe(false);
        fake.storage.get = get;
        await fake.storage.set({
            settings: {
                preservedOrigins: ['https://a.example', 'https://b.example'],
            },
        });
        expect(
            await responseFor(
                handler,
                run({
                    preservedOrigins: [
                        'HTTPS://B.EXAMPLE',
                        'https://a.example',
                        'https://a.example',
                    ],
                    metadata: 1,
                }),
            ),
        ).toMatchObject({ ok: true });
    });
    it('keeps the validated plan fixed when settings change after removal starts', async () => {
        const entered = deferred();
        const gate = deferred();
        const calls = [];
        const settings = applyPreset(normalizeSettings(), 'safe');
        const fake = createFakeChrome({
            initialStorage: { settings },
            removeBrowsingData: (opts, types) => {
                calls.push(types);
                entered.resolve();
                return gate.promise;
            },
        });
        const running = responseFor(attach(fake), run(settings));
        await entered.promise;
        await fake.storage.set({ settings: normalizeSettings() });
        gate.resolve();
        await running;
        expect(calls).toHaveLength(1);
        expect(calls[0].cookies).toBeUndefined();
    });
    it('accepts read-only state requests only from the extension with no extra fields', async () => {
        const fake = createFakeChrome({
            initialStorage: {
                lastRun: { status: 'deleting', operationId: 'x' },
            },
        });
        const handler = attach(fake);
        const before = fake.storage.snapshot();
        expect(
            await responseFor(handler, { type: 'GET_RUN_STATE' }),
        ).toMatchObject({ ok: true, inFlight: false, lastRun: before.lastRun });
        expect(
            await responseFor(handler, { type: 'GET_RUN_STATE', extra: 1 }),
        ).toMatchObject({ code: 'INVALID_REQUEST' });
        expect(
            await new Promise((resolve) =>
                handler.listener(
                    { type: 'GET_RUN_STATE' },
                    { id: 'foreign' },
                    resolve,
                ),
            ),
        ).toMatchObject({ code: 'INVALID_REQUEST' });
        expect(fake.storage.snapshot()).toEqual(before);
        fake.storage.get = async () => {
            throw new Error('unreadable');
        };
        expect(
            await responseFor(handler, { type: 'GET_RUN_STATE' }),
        ).toMatchObject({ code: 'JOURNAL_FAILED' });
    });
});

describe('confirmation and repair races', () => {
    it.each(['since-mode', 'confirm-before-run', 'history'])(
        'invalidates confirmation for %s before saving',
        async (key) => {
            const fake = createFakeChrome();
            attach(fake);
            const { document, controller } = popup(fake);
            await controller.load();
            await controller.requestRun('delete_only');
            const input =
                key === 'history'
                    ? document.querySelectorAll('[data-type]')[0]
                    : document.getElementById(key);
            input.value = 'day';
            input.checked = false;
            input.dispatchEvent({ type: 'change' });
            expect(document.getElementById('confirm-run').hidden).toBe(true);
            await flush();
        },
    );
    it('retains confirmation for equivalent saves, but invalidates external effective changes', async () => {
        const fake = createFakeChrome({
            initialStorage: {
                settings: { preservedOrigins: ['https://a.example'] },
            },
        });
        attach(fake);
        const { document, controller } = popup(fake);
        await controller.load();
        await controller.requestRun('delete_only');
        await fake.storage.set({
            settings: {
                preservedOrigins: ['HTTPS://A.EXAMPLE', 'https://a.example'],
            },
        });
        await flush();
        expect(document.getElementById('confirm-run').hidden).toBe(false);
        await fake.storage.set({
            settings: { preservedOrigins: ['https://b.example'] },
        });
        expect(document.getElementById('confirm-run').hidden).toBe(true);
    });
    it('does not execute after a failed save and waits for delayed saving', async () => {
        const fake = createFakeChrome({ removeBrowsingData: vi.fn() });
        attach(fake);
        const { document, controller } = popup(fake);
        await controller.load();
        const gate = deferred();
        const entered = deferred();
        const set = fake.storage.set;
        fake.storage.set = async (values) => {
            entered.resolve();
            await gate.promise;
            return set(values);
        };
        const input = document.getElementById('since-mode');
        input.value = 'day';
        input.dispatchEvent({ type: 'change' });
        await entered.promise;
        const pending = controller.requestRun('delete_only');
        expect(document.getElementById('confirm-run').hidden).toBe(true);
        gate.reject(new Error('save failed'));
        await pending;
        await flush();
        // The failure must not run anything, but it must not lock the popup:
        // the next request shows stored values instead of executing.
        expect(document.getElementById('confirm-run').hidden).toBe(true);
        expect(document.getElementById('run-delete').disabled).toBe(false);
        expect(input.value).toBe('all');
        expect(fake.storage.snapshot().lastRun).toBeUndefined();
        fake.storage.set = set;
        input.dispatchEvent({ type: 'change' });
        await new Promise((resolve) => setImmediate(resolve));
        await controller.requestRun('delete_only');
        expect(document.getElementById('confirm-run').hidden).toBe(false);
    });
    it('prevents double preparation and double confirmation, and supports confirmation OFF', async () => {
        const fake = createFakeChrome();
        attach(fake);
        const { document, controller } = popup(fake);
        await controller.load();
        await Promise.all([
            controller.requestRun('delete_only'),
            controller.requestRun('delete_only'),
        ]);
        const sent = vi.spyOn(fake.chromeApi.runtime, 'sendMessage');
        document.getElementById('confirm-run').dispatchEvent({ type: 'click' });
        document.getElementById('confirm-run').dispatchEvent({ type: 'click' });
        await new Promise((resolve) => setImmediate(resolve));
        expect(
            sent.mock.calls.filter(([m]) => m.type === 'RUN_SECURE_CLOSE'),
        ).toHaveLength(1);
        await fake.storage.set({ settings: { confirmBeforeRun: false } });
        await flush();
        await controller.requestRun('delete_only');
        expect(
            sent.mock.calls.filter(([m]) => m.type === 'RUN_SECURE_CLOSE'),
        ).toHaveLength(2);
    });
    it('rechecks a stale confirmed snapshot even if its storage notification was missed', async () => {
        const fake = createFakeChrome();
        attach(fake);
        const { document, controller } = popup(fake);
        await controller.load();
        await controller.requestRun('delete_only');
        const get = fake.storage.get;
        fake.storage.get = async (key) =>
            key === 'settings'
                ? { settings: applyPreset(normalizeSettings(), 'safe') }
                : get(key);
        document.getElementById('confirm-run').dispatchEvent({ type: 'click' });
        await new Promise((resolve) => setImmediate(resolve));
        expect(document.getElementById('message').textContent).toContain(
            'SETTINGS_CHANGED',
        );
        expect(fake.storage.snapshot().lastRun).toBeUndefined();
    });
    it('deletes the named origin after another UI inserts a row; missing targets are no-ops', async () => {
        const fake = createFakeChrome({
            initialStorage: {
                settings: {
                    preservedOrigins: [
                        'https://b.example',
                        'https://c.example',
                    ],
                },
            },
        });
        const { document, c } = options(fake);
        await c.load();
        const button =
            document.getElementById('origin-list').children[0].children[0];
        await fake.storage.set({
            settings: {
                preservedOrigins: [
                    'https://a.example',
                    'https://b.example',
                    'https://c.example',
                ],
            },
        });
        button.dispatchEvent({ type: 'click' });
        await new Promise((resolve) => setImmediate(resolve));
        await c.removeOrigin('https://b.example');
        expect(fake.storage.snapshot().settings.preservedOrigins).toEqual([
            'https://a.example',
            'https://c.example',
        ]);
    });
    it('repairs only after preview and confirmation, preserving good origins and other fields', async () => {
        const fake = createFakeChrome({
            initialStorage: {
                settings: {
                    sinceMode: 'week',
                    preservedOrigins: ['https://keep.example', 'invalid'],
                },
            },
        });
        const confirm = vi.fn(() => false);
        const { document, c } = options(fake, confirm);
        await c.load();
        expect(document.getElementById('repair-origins').value).toBe(
            'https://keep.example',
        );
        expect(document.getElementById('repair-summary').textContent).toContain(
            '不正要素 1件',
        );
        const before = fake.storage.snapshot();
        await c.repair();
        expect(fake.storage.snapshot()).toEqual(before);
        confirm.mockReturnValue(true);
        await c.repair();
        expect(fake.storage.snapshot().settings).toMatchObject({
            sinceMode: 'week',
            preservedOrigins: ['https://keep.example'],
        });
        expect(fake.storage.snapshot().lastRun).toBeUndefined();
    });
    it('does not auto-select 100 origins, and requires re-entry or reset for a damaged type', async () => {
        const many = Array.from(
            { length: 101 },
            (_, i) => `https://s${i}.example`,
        );
        const fake = createFakeChrome({
            initialStorage: { settings: { preservedOrigins: many } },
        });
        const { document, c } = options(fake);
        await c.load();
        await c.repair();
        expect(fake.storage.snapshot().settings.preservedOrigins).toHaveLength(
            101,
        );
        document.getElementById('repair-origins').value = many
            .slice(0, 100)
            .join('\n');
        await c.repair();
        expect(fake.storage.snapshot().settings.preservedOrigins).toHaveLength(
            100,
        );
        await fake.storage.set({ settings: { preservedOrigins: null } });
        await c.load();
        await c.repair();
        expect(fake.storage.snapshot().settings.preservedOrigins).toBe(null);
        document.getElementById('repair-origins').value =
            'https://entered.example';
        await c.repair();
        expect(fake.storage.snapshot().settings.preservedOrigins).toEqual([
            'https://entered.example',
        ]);
    });
    it('rejects repair if another UI changes settings during confirmation, and reports write failures', async () => {
        const bad = { preservedOrigins: ['https://keep.example', 'invalid'] };
        const fake = createFakeChrome({ initialStorage: { settings: bad } });
        const { document, c } = options(fake, () => {
            void fake.storage.set({
                settings: { preservedOrigins: ['https://new.example'] },
            });
            return true;
        });
        await c.load();
        await c.repair();
        expect(fake.storage.snapshot().settings.preservedOrigins).toEqual([
            'https://new.example',
        ]);
        expect(document.getElementById('message').textContent).toContain(
            '変わりました',
        );
        const other = options(fake);
        await fake.storage.set({ settings: bad });
        await other.c.load();
        fake.storage.set = async () => {
            throw new Error('write failed');
        };
        await other.c.repair();
        expect(fake.storage.snapshot().settings).toEqual(bad);
    });
    it('cancels reset and rejects a reset whose confirmation became stale', async () => {
        const fake = createFakeChrome({
            initialStorage: { settings: { confirmBeforeRun: false } },
        });
        const { c } = options(fake, () => false);
        await c.load();
        await c.reset();
        expect(fake.storage.snapshot().settings.confirmBeforeRun).toBe(false);
        const other = options(fake, () => {
            void fake.storage.set({ settings: { sinceMode: 'week' } });
            return true;
        });
        await other.c.load();
        await other.c.reset();
        expect(fake.storage.snapshot().settings.sinceMode).toBe('week');
    });
});

describe('runtime state changes before dispatch', () => {
    const stages = [
        {
            name: 'confirmed settings read',
            confirm: true,
            phase: 'execute',
            mode: 'delete_only',
            gate: 'settings',
            read: 1,
        },
        {
            name: 'confirmed window lookup',
            confirm: true,
            phase: 'execute',
            mode: 'delete_and_close',
            gate: 'window',
        },
        {
            name: 'confirmation OFF settings read',
            confirm: false,
            phase: 'execute',
            mode: 'delete_only',
            gate: 'settings',
            read: 2,
        },
        {
            name: 'confirmation OFF window lookup',
            confirm: false,
            phase: 'execute',
            mode: 'delete_and_close',
            gate: 'window',
        },
        {
            name: 'confirmation preparation',
            confirm: true,
            phase: 'prepare',
            mode: 'delete_only',
            gate: 'settings',
            read: 1,
        },
        {
            name: 'confirmation OFF preparation',
            confirm: false,
            phase: 'prepare',
            mode: 'delete_only',
            gate: 'settings',
            read: 1,
        },
    ];

    async function startPaused(stage) {
        const remove = vi.fn(async () => undefined);
        const settings = normalizeSettings({ confirmBeforeRun: stage.confirm });
        const fake = createFakeChrome({
            initialStorage: { settings },
            windows: [{ id: 1, type: 'normal' }],
            removeBrowsingData: remove,
        });
        attach(fake);
        const { document, controller } = popup(fake);
        await controller.load();
        if (stage.confirm && stage.phase === 'execute')
            await controller.requestRun(stage.mode);
        const gate = deferred();
        const entered = deferred();
        const get = fake.storage.get;
        const getCurrent = fake.chromeApi.windows.getCurrent;
        let reads = 0;
        fake.storage.get = async (key) => {
            if (
                key === 'settings' &&
                stage.gate === 'settings' &&
                ++reads === stage.read
            ) {
                entered.resolve();
                await gate.promise;
            }
            return get(key);
        };
        fake.chromeApi.windows.getCurrent = async () => {
            if (stage.gate === 'window') {
                entered.resolve();
                await gate.promise;
            }
            return getCurrent();
        };
        const send = fake.chromeApi.runtime.sendMessage;
        let stateOverride = null;
        const sent = vi
            .spyOn(fake.chromeApi.runtime, 'sendMessage')
            .mockImplementation((message, callback) => {
                if (message.type === 'GET_RUN_STATE' && stateOverride)
                    return callback(stateOverride);
                return send(message, callback);
            });
        const work =
            stage.confirm && stage.phase === 'execute'
                ? controller.execute(stage.mode, settings)
                : controller.requestRun(stage.mode);
        await entered.promise;
        return {
            fake,
            document,
            controller,
            remove,
            sent,
            work,
            release: gate.resolve,
            async notify(state) {
                stateOverride = state;
                fake.chromeApi.storage.onChanged.emit({ lastRun: {} }, 'local');
                await new Promise((resolve) => setImmediate(resolve));
            },
        };
    }

    it.each(
        stages.flatMap((stage) =>
            [false, true].map((recover) => ({ ...stage, recover })),
        ),
    )(
        'holds $name after failed state lookup (recovered=$recover)',
        async (stage) => {
            const paused = await startPaused(stage);
            await paused.notify({ ok: false, code: 'JOURNAL_FAILED' });
            expect(
                paused.document.getElementById('status-label').textContent,
            ).toBe('状態を確認できません');
            if (stage.recover) await paused.notify(null);
            paused.release();
            await paused.work;
            expect(
                paused.sent.mock.calls.filter(
                    ([message]) => message.type === 'RUN_SECURE_CLOSE',
                ),
            ).toHaveLength(0);
            expect(paused.remove).not.toHaveBeenCalled();
            expect(paused.fake.removed).toEqual([]);
            expect(paused.fake.storage.snapshot().lastRun).toBeUndefined();
            expect(paused.document.getElementById('confirm-run').hidden).toBe(
                true,
            );
        },
    );

    it.each([
        {
            name: 'active execution',
            state: { ok: true, inFlight: true, lastRun: null },
        },
        {
            name: 'recovery required',
            state: {
                ok: true,
                inFlight: false,
                lastRun: {
                    operationId: 'old',
                    revision: 1,
                    status: 'deleting',
                },
            },
        },
    ])(
        'holds a prepared request when state becomes $name',
        async ({ state }) => {
            const paused = await startPaused(stages[1]);
            await paused.notify(state);
            paused.release();
            await paused.work;
            expect(
                paused.sent.mock.calls.filter(
                    ([message]) => message.type === 'RUN_SECURE_CLOSE',
                ),
            ).toHaveLength(0);
            expect(paused.remove).not.toHaveBeenCalled();
            expect(paused.fake.removed).toEqual([]);
        },
    );

    it('invalidates visible confirmation after state loss and requires a fresh user request', async () => {
        const remove = vi.fn(async () => undefined);
        const fake = createFakeChrome({ removeBrowsingData: remove });
        attach(fake);
        const { document, controller } = popup(fake);
        await controller.load();
        await controller.requestRun('delete_only');
        const send = fake.chromeApi.runtime.sendMessage;
        fake.chromeApi.runtime.sendMessage = (message, callback) =>
            message.type === 'GET_RUN_STATE'
                ? callback({ ok: false })
                : send(message, callback);
        await controller.load();
        const hiddenAfterFailure =
            document.getElementById('confirm-run').hidden;
        fake.chromeApi.runtime.sendMessage = send;
        await controller.load();
        document.getElementById('confirm-run').dispatchEvent({ type: 'click' });
        await new Promise((resolve) => setImmediate(resolve));
        expect(remove).not.toHaveBeenCalled();
        expect(hiddenAfterFailure).toBe(true);
        await controller.requestRun('delete_only');
        expect(document.getElementById('confirm-run').hidden).toBe(false);
        document.getElementById('confirm-run').dispatchEvent({ type: 'click' });
        await new Promise((resolve) => setImmediate(resolve));
        expect(remove).toHaveBeenCalledTimes(1);
    });

    it.each([stages[0], stages[3]])(
        'allows $name after an unchanged safe state refresh',
        async (stage) => {
            const paused = await startPaused(stage);
            await paused.notify(null);
            paused.release();
            await paused.work;
            expect(
                paused.sent.mock.calls.filter(
                    ([message]) => message.type === 'RUN_SECURE_CLOSE',
                ),
            ).toHaveLength(1);
            expect(paused.remove).toHaveBeenCalledTimes(1);
            expect(paused.fake.removed).toEqual(
                stage.mode === 'delete_and_close' ? [1] : [],
            );
        },
    );
});

describe('state observer ordering and disposal', () => {
    it('discards old initial and query responses after a notification; ignores unrelated changes', async () => {
        const fake = createFakeChrome();
        const replies = [];
        const states = [];
        fake.chromeApi.runtime.sendMessage = (_, callback) =>
            replies.push(callback);
        const observer = observeRuntimeState({
            chromeApi: fake.chromeApi,
            onState: (state) => states.push(state),
        });
        disposables.push(observer);
        const initial = observer.refresh();
        await flush();
        fake.chromeApi.storage.onChanged.emit({ other: {} }, 'local');
        fake.chromeApi.storage.onChanged.emit({ lastRun: {} }, 'sync');
        expect(replies).toHaveLength(1);
        fake.chromeApi.storage.onChanged.emit({ lastRun: {} }, 'local');
        await flush();
        replies[1]({
            ok: true,
            inFlight: false,
            lastRun: { operationId: 'new', revision: 3, status: 'ok' },
        });
        await flush();
        replies[0]({
            ok: true,
            inFlight: false,
            lastRun: { operationId: 'old', revision: 8, status: 'deleting' },
        });
        await initial;
        expect(states).toHaveLength(1);
        expect(states[0].lastRun.operationId).toBe('new');
        const newer = observer.refresh();
        replies[2]({
            ok: true,
            inFlight: false,
            lastRun: { operationId: 'new', revision: 2, status: 'deleting' },
        });
        await newer;
        expect(states.at(-1).lastRun.status).toBe('ok');
        observer.dispose();
        expect(fake.chromeApi.storage.onChanged.size()).toBe(0);
    });
    it('stops polling on error/dispose, and never re-enables execution after failed state lookup', async () => {
        vi.useFakeTimers();
        const fake = createFakeChrome();
        fake.chromeApi.runtime.sendMessage = (_, callback) =>
            callback({ ok: true, inFlight: true, lastRun: null });
        const { document, controller } = popup(fake);
        await controller.load();
        expect(vi.getTimerCount()).toBe(1);
        fake.chromeApi.runtime.sendMessage = (_, callback) =>
            callback({ ok: false });
        await vi.advanceTimersByTimeAsync(250);
        expect(document.getElementById('status-label').textContent).toBe(
            '状態を確認できません',
        );
        expect(document.getElementById('run-delete').disabled).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
        controller.dispose();
        controller.dispose();
        expect(fake.chromeApi.storage.onChanged.size()).toBe(0);
        fake.chromeApi.runtime.sendMessage = () => {};
        const next = popup(fake);
        const loading = next.controller.load();
        await vi.advanceTimersByTimeAsync(5000);
        await loading;
        expect(next.document.getElementById('run-delete').disabled).toBe(true);
        next.controller.dispose();
        expect(vi.getTimerCount()).toBe(0);
    });
    it('shows recovery only for stopped blocking journals and catches recovery communication failure', async () => {
        const fake = createFakeChrome({
            initialStorage: {
                lastRun: { operationId: 'old', status: 'deleting' },
            },
        });
        attach(fake);
        const { document, controller } = popup(fake);
        await controller.load();
        expect(document.getElementById('acknowledge').hidden).toBe(false);
        const send = fake.chromeApi.runtime.sendMessage;
        fake.chromeApi.runtime.sendMessage = (message, callback) => {
            if (message.type === 'ACKNOWLEDGE_RECOVERY')
                throw new Error('lost');
            return send(message, callback);
        };
        document.getElementById('acknowledge').dispatchEvent({ type: 'click' });
        await new Promise((resolve) => setImmediate(resolve));
        expect(document.getElementById('message').textContent).toContain(
            '送信できません',
        );
        fake.chromeApi.runtime.sendMessage = send;
        document.getElementById('acknowledge').dispatchEvent({ type: 'click' });
        await new Promise((resolve) => setImmediate(resolve));
        expect(fake.storage.snapshot().lastRun.status).toBe(
            'interrupted_unknown',
        );
        expect(document.getElementById('run-delete').disabled).toBe(false);
    });
    it('disposes pending queries and event handlers when the page is hidden', async () => {
        vi.useFakeTimers();
        const fake = createFakeChrome();
        let hide;
        const windowRef = {
            setTimeout,
            clearTimeout,
            addEventListener: (_, cb) => {
                hide = cb;
            },
            removeEventListener: vi.fn(),
        };
        fake.chromeApi.runtime.sendMessage = () => {};
        const c = createPopupController({
            document: createPopupDocument(),
            chromeApi: fake.chromeApi,
            windowRef,
        });
        const loading = c.load();
        hide();
        await loading;
        expect(fake.chromeApi.storage.onChanged.size()).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        await c.requestRun('delete_only');
        expect(windowRef.removeEventListener).toHaveBeenCalled();
    });
});
