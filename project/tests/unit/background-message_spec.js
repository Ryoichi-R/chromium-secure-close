import { describe, expect, it } from 'vitest';
import { createBackgroundHandler } from '../../extension/background.js';
import { createFakeChrome, createStorageArea } from '../support/fake-chrome.js';

function responseFor(handler, message, sender = { id: 'fake-extension-id' }) {
    return new Promise((resolve) => handler.listener(message, sender, resolve));
}

describe('background message contract', () => {
    it.each([false, true])(
        'reconciles delayed closes (session storage: %s)',
        async (useSession) => {
            const windows = [
                { id: 1, type: 'normal' },
                { id: 2, type: 'normal' },
            ];
            const fake = createFakeChrome({
                windows,
                removeWindow: async () => {},
            });
            if (useSession)
                fake.chromeApi.storage.session = createStorageArea();
            const handler = createBackgroundHandler({
                chromeApi: fake.chromeApi,
            });
            const request = {
                type: 'RUN_SECURE_CLOSE',
                mode: 'delete_and_close',
                settings: {},
                initiatorWindowId: 1,
            };
            const initial = await responseFor(handler, request);
            expect(initial.record).toMatchObject({
                status: 'closing_final_expected',
                pendingWindowIds: [1, 2],
                remainingWindows: null,
            });
            const observer = useSession
                ? createBackgroundHandler({ chromeApi: fake.chromeApi })
                : handler;
            await observer.onWindowRemoved(99);
            expect(fake.storage.snapshot().lastRun.revision).toBe(
                initial.record.revision,
            );
            fake.setWindows([windows[0]]);
            await observer.onWindowRemoved(2);
            expect(fake.storage.snapshot().lastRun.pendingWindowIds).toEqual([
                1,
            ]);
            fake.setWindows([]);
            await Promise.all([
                observer.onWindowRemoved(1),
                observer.onWindowRemoved(1),
            ]);
            expect(fake.storage.snapshot().lastRun).toMatchObject({
                status: 'ok',
                remainingWindows: 0,
            });
            expect(fake.removed).toEqual([2, 1]);
        },
    );

    it('keeps provisional results across browser restarts and rejects stale close events', async () => {
        const fake = createFakeChrome({
            windows: [{ id: 1, type: 'normal' }],
            removeWindow: async () => {},
        });
        fake.chromeApi.storage.session = createStorageArea();
        const handler = createBackgroundHandler({ chromeApi: fake.chromeApi });
        const result = await responseFor(handler, {
            type: 'RUN_SECURE_CLOSE',
            mode: 'delete_and_close',
            settings: {},
            initiatorWindowId: 1,
        });
        fake.chromeApi.storage.session = createStorageArea();
        const restarted = createBackgroundHandler({
            chromeApi: fake.chromeApi,
        });
        await restarted.onWindowRemoved(1);
        expect(fake.storage.snapshot().lastRun).toEqual(result.record);
        const next = await responseFor(handler, {
            type: 'RUN_SECURE_CLOSE',
            mode: 'delete_only',
            settings: {},
            initiatorWindowId: null,
        });
        await handler.onWindowRemoved(1);
        expect(fake.storage.snapshot().lastRun).toEqual(next.record);
    });
    it('rejects foreign senders and unknown fields', async () => {
        const fake = createFakeChrome();
        const handler = createBackgroundHandler({ chromeApi: fake.chromeApi });
        expect(
            await responseFor(
                handler,
                {
                    type: 'RUN_SECURE_CLOSE',
                    mode: 'delete_only',
                    settings: {},
                    initiatorWindowId: null,
                },
                { id: 'other' },
            ),
        ).toMatchObject({ code: 'INVALID_REQUEST' });
        expect(
            await responseFor(handler, {
                type: 'RUN_SECURE_CLOSE',
                mode: 'delete_only',
                settings: {},
                initiatorWindowId: null,
                extra: true,
            }),
        ).toMatchObject({ code: 'INVALID_REQUEST' });
        expect(
            await responseFor(handler, {
                type: 'RUN_SECURE_CLOSE',
                mode: 'delete_and_close',
                settings: {},
                initiatorWindowId: null,
            }),
        ).toMatchObject({ code: 'INVALID_REQUEST' });
        expect(
            await responseFor(handler, {
                type: 'RUN_SECURE_CLOSE',
                mode: 'delete_and_close',
                settings: {},
                initiatorWindowId: -1,
            }),
        ).toMatchObject({ code: 'INVALID_REQUEST' });
    });

    it('returns BUSY synchronously while a run is in flight', async () => {
        let release;
        const fake = createFakeChrome({
            removeBrowsingData: () =>
                new Promise((resolve) => {
                    release = resolve;
                }),
        });
        const handler = createBackgroundHandler({ chromeApi: fake.chromeApi });
        const first = responseFor(handler, {
            type: 'RUN_SECURE_CLOSE',
            mode: 'delete_only',
            settings: {},
            initiatorWindowId: null,
        });
        const second = await responseFor(handler, {
            type: 'RUN_SECURE_CLOSE',
            mode: 'delete_only',
            settings: {},
            initiatorWindowId: null,
        });
        expect(second).toMatchObject({ ok: false, code: 'BUSY' });
        await new Promise((resolve) => setImmediate(resolve));
        release();
        expect((await first).ok).toBe(true);
    });
});
