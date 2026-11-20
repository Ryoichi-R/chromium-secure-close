import {
    DEFAULT_SETTINGS,
    MAX_PRESERVED_ORIGINS,
    PRESET_LABELS,
    applyPreset,
    detectPreset,
    normalizeOrigin,
    normalizeSettings,
    requireValidSettings,
    validateSettings,
    SETTINGS_INVALID_MESSAGE,
} from '../lib/settings.js';
import { toRunViewModel, renderTypeResults } from '../lib/view-model.js';
import { observeRuntimeState } from '../lib/runtime-state.js';

function byId(documentRef, id) {
    return documentRef.getElementById(id);
}

export function createOptionsController({
    document: documentRef,
    chromeApi,
    windowRef = globalThis.window,
} = {}) {
    const inputs = [...documentRef.querySelectorAll('[data-type]')];
    const presetButtons = [...documentRef.querySelectorAll('[data-preset]')];
    const sinceInput = byId(documentRef, 'since-mode');
    const confirmInput = byId(documentRef, 'confirm-before-run');
    const resetButton = byId(documentRef, 'reset');
    const originInput = byId(documentRef, 'origin-input');
    const addOriginButton = byId(documentRef, 'add-origin');
    const originList = byId(documentRef, 'origin-list');
    const presetLabel = byId(documentRef, 'preset-label');
    const statusBox = byId(documentRef, 'run-status');
    const statusLabel = byId(documentRef, 'status-label');
    const statusSummary = byId(documentRef, 'status-summary');
    const reasonList = byId(documentRef, 'reason-list');
    const errorMessage = byId(documentRef, 'error-message');
    const messageBox = byId(documentRef, 'message');
    const repairBox = byId(documentRef, 'settings-repair');
    const repairOrigins = byId(documentRef, 'repair-origins');
    const repairSummary = byId(documentRef, 'repair-summary');
    const repairButton = byId(documentRef, 'repair-save');
    let repairSnapshot;
    let repairRaw;
    let runtimeState = { known: false, inFlight: false };
    let invalidSettings = false;
    let disposed = false;
    const listeners = [];
    const originListeners = [];
    function listen(element, event, callback) {
        if (!element) return;
        element.addEventListener(event, callback);
        listeners.push(() => element.removeEventListener(event, callback));
    }
    let currentSettings = normalizeSettings();
    let settingsWriteTail = Promise.resolve();

    function enqueueSettingsWrite(task) {
        const run = settingsWriteTail.then(task, task);
        settingsWriteTail = run.catch(() => undefined);
        return run;
    }

    function readPatch() {
        const dataTypes = {};
        for (const input of inputs)
            dataTypes[input.dataset.type] = Boolean(input.checked);
        return {
            dataTypes,
            sinceMode: sinceInput.value,
            confirmBeforeRun: Boolean(confirmInput.checked),
        };
    }

    function readSettings() {
        return normalizeSettings({
            ...readPatch(),
            preservedOrigins: currentSettings.preservedOrigins,
        });
    }

    async function readLatestSettings() {
        const saved = await chromeApi.storage.local.get('settings');
        return requireValidSettings(saved.settings);
    }

    function renderOrigins(origins) {
        for (const remove of originListeners.splice(0)) remove();
        originList.replaceChildren();
        for (const origin of origins) {
            const row = documentRef.createElement('li');
            row.textContent = origin;
            const removeButton = documentRef.createElement('button');
            removeButton.type = 'button';
            removeButton.textContent = '削除';
            const click = () => void removeOrigin(origin);
            removeButton.addEventListener('click', click);
            originListeners.push(() =>
                removeButton.removeEventListener('click', click),
            );
            row.append(removeButton);
            originList.append(row);
        }
    }

    function applySettings(settings) {
        currentSettings = normalizeSettings(settings);
        for (const input of inputs)
            input.checked = currentSettings.dataTypes[input.dataset.type];
        sinceInput.value = currentSettings.sinceMode;
        confirmInput.checked = currentSettings.confirmBeforeRun;
        const presetId = detectPreset(currentSettings);
        if (presetLabel)
            presetLabel.textContent =
                PRESET_LABELS[presetId] || PRESET_LABELS.custom;
        for (const button of presetButtons)
            button.setAttribute(
                'aria-pressed',
                String(button.dataset.preset === presetId),
            );
        renderOrigins(currentSettings.preservedOrigins);
    }

    async function storeSettings(settings, message) {
        settings = requireValidSettings(settings);
        if (disposed) return;
        await chromeApi.storage.local.set({ settings });
        applySettings(settings);
        messageBox.textContent = message;
        return settings;
    }

    function save(patch = readPatch(), message = '設定を保存しました。') {
        const capturedPatch = {
            ...patch,
            ...(patch.dataTypes ? { dataTypes: { ...patch.dataTypes } } : {}),
            ...(patch.preservedOrigins
                ? { preservedOrigins: [...patch.preservedOrigins] }
                : {}),
        };
        return enqueueSettingsWrite(async () => {
            try {
                const latest = await readLatestSettings();
                const settings = requireValidSettings({
                    ...latest,
                    ...capturedPatch,
                    dataTypes: capturedPatch.dataTypes
                        ? { ...latest.dataTypes, ...capturedPatch.dataTypes }
                        : latest.dataTypes,
                    preservedOrigins: Object.hasOwn(
                        capturedPatch,
                        'preservedOrigins',
                    )
                        ? capturedPatch.preservedOrigins
                        : latest.preservedOrigins,
                });
                return await storeSettings(settings, message);
            } catch {
                if (disposed) return;
                try {
                    const saved = await chromeApi.storage.local.get('settings');
                    if (disposed) return;
                    inspectSettings(saved.settings);
                    if (!invalidSettings)
                        messageBox.textContent =
                            '設定を保存できません。保存済みの値を表示しています。';
                } catch {
                    if (disposed) return;
                    applySettings(currentSettings);
                    messageBox.textContent =
                        '設定を保存できません。現在の保存値も確認できません。設定画面を開き直してください。';
                }
            }
        });
    }

    function renderRun(lastRun) {
        const model = toRunViewModel(lastRun, runtimeState);
        renderTypeResults(documentRef, model);
        statusLabel.textContent = model.label;
        statusSummary.textContent = model.summary;
        statusBox.className = model.tone;
        reasonList.replaceChildren();
        for (const reason of model.reasons) {
            const item = documentRef.createElement('li');
            item.textContent = reason.text;
            reasonList.append(item);
        }
        errorMessage.textContent = model.errorMessage || '';
    }

    async function addOrigin() {
        try {
            const origin = normalizeOrigin(originInput.value);
            await enqueueSettingsWrite(async () => {
                const latest = await readLatestSettings();
                if (latest.preservedOrigins.includes(origin)) {
                    messageBox.textContent =
                        'このoriginは既に登録されています。';
                    return latest;
                }
                if (latest.preservedOrigins.length >= MAX_PRESERVED_ORIGINS) {
                    messageBox.textContent = `ログイン維持サイトは${MAX_PRESERVED_ORIGINS}件までです。`;
                    return latest;
                }
                const settings = requireValidSettings({
                    ...latest,
                    preservedOrigins: [...latest.preservedOrigins, origin],
                });
                await storeSettings(
                    settings,
                    'ログイン維持サイトを追加しました。',
                );
                originInput.value = '';
                return settings;
            });
        } catch (error) {
            messageBox.textContent =
                error.message || 'originを追加できません。';
        }
    }

    async function removeOrigin(value) {
        try {
            const origin = normalizeOrigin(value);
            await enqueueSettingsWrite(async () => {
                const latest = await readLatestSettings();
                if (!latest.preservedOrigins.includes(origin)) return latest;
                return storeSettings(
                    {
                        ...latest,
                        preservedOrigins: latest.preservedOrigins.filter(
                            (item) => item !== origin,
                        ),
                    },
                    'ログイン維持サイトを削除しました。',
                );
            });
        } catch (error) {
            messageBox.textContent =
                error.message || 'originを削除できません。';
        }
    }

    // Explicit repair never silently chooses which of >100 valid origins to keep.
    function inspectSettings(raw) {
        const validation = validateSettings(raw);
        invalidSettings = !validation.ok;
        for (const element of [
            ...inputs,
            ...presetButtons,
            sinceInput,
            confirmInput,
            addOriginButton,
            originInput,
        ])
            element.disabled = invalidSettings;
        if (repairBox) repairBox.hidden = !invalidSettings;
        if (validation.ok) {
            repairSnapshot = undefined;
            applySettings(validation.settings);
        } else {
            if (
                JSON.stringify(raw) !== repairSnapshot ||
                !messageBox.textContent
            )
                messageBox.textContent = SETTINGS_INVALID_MESSAGE;
            renderOrigins([]);
            const snapshot = JSON.stringify(raw);
            if (snapshot !== repairSnapshot) {
                repairSnapshot = snapshot;
                repairRaw = raw;
                if (repairOrigins)
                    repairOrigins.value = validation.validOrigins.join('\n');
            }
            if (repairSummary)
                repairSummary.textContent = `保持候補 ${validation.validOrigins.length}件 / 不正要素 ${validation.invalidOriginCount}件。保持するoriginを1行ずつ入力し、100件以下にしてください。保存前に全件を確認します。`;
            const requiresReset = validation.errors.some(
                (error) => error.field !== 'preservedOrigins',
            );
            if (repairButton) repairButton.disabled = requiresReset;
            if (requiresReset && repairSummary)
                repairSummary.textContent =
                    '削除設定が不正です。維持するサイトを控えてから「既定値に戻す」で設定を初期化し、再登録してください。';
        }
    }

    async function repair() {
        const snapshot = repairSnapshot;
        const raw = repairRaw;
        const text = repairOrigins?.value || '';
        const origins = text
            .split(/\r?\n/)
            .map((value) => value.trim())
            .filter(Boolean);
        try {
            if (!invalidSettings || disposed) return;
            // A type-damaged/empty list requires re-entry or the separate reset action.
            if (!origins.length)
                throw new Error(
                    '維持するoriginを再入力するか、確認付きの「既定値に戻す」を使用してください。',
                );
            const settings = requireValidSettings({
                ...raw,
                preservedOrigins: origins,
            });
            if (
                typeof windowRef?.confirm !== 'function' ||
                !windowRef.confirm(
                    `次の${settings.preservedOrigins.length}件を保持し、一覧にない要素を除外して保存します。\n` +
                        settings.preservedOrigins.join('\n'),
                )
            )
                return;
            await enqueueSettingsWrite(async () => {
                const saved = await chromeApi.storage.local.get('settings');
                if (JSON.stringify(saved.settings) !== snapshot)
                    throw new Error(
                        '設定が変わりました。修復内容をもう一度確認してください。',
                    );
                await storeSettings(
                    settings,
                    '設定を修復しました。実行は開始していません。',
                );
            });
        } catch (error) {
            messageBox.textContent = error.message || '修復を保存できません。';
        } finally {
            await observer.refresh();
        }
    }

    async function reset() {
        try {
            const saved = await chromeApi.storage.local.get('settings');
            const snapshot = JSON.stringify(saved.settings);
            if (
                typeof windowRef?.confirm !== 'function' ||
                !windowRef.confirm(
                    '設定とログイン維持リストを既定値へ戻しますか？',
                )
            )
                return;
            await enqueueSettingsWrite(async () => {
                const latest = await chromeApi.storage.local.get('settings');
                if (JSON.stringify(latest.settings) !== snapshot)
                    throw new Error(
                        '設定が変わりました。もう一度確認してください。',
                    );
                await storeSettings(
                    normalizeSettings(DEFAULT_SETTINGS),
                    '既定値へ戻しました。',
                );
            });
        } catch (error) {
            messageBox.textContent = error.message || '設定を保存できません。';
        } finally {
            await observer.refresh();
        }
    }

    const observer = observeRuntimeState({
        chromeApi,
        windowRef,
        onDispose: dispose,
        onState(state) {
            runtimeState = state;
            if (state.known) inspectSettings(state.rawSettings);
            renderRun(state.lastRun);
        },
    });
    async function load() {
        await observer.refresh();
    }
    function dispose() {
        if (disposed) return;
        disposed = true;
        for (const remove of [...listeners, ...originListeners]) remove();
        observer.dispose();
    }

    for (const input of inputs) {
        listen(
            input,
            'change',
            () =>
                void save({
                    dataTypes: { [input.dataset.type]: Boolean(input.checked) },
                }),
        );
    }
    for (const button of presetButtons) {
        listen(button, 'click', () => {
            try {
                const next = applyPreset(readSettings(), button.dataset.preset);
                void save({ dataTypes: next.dataTypes });
            } catch (error) {
                messageBox.textContent =
                    error.message || 'プリセットを適用できません。';
            }
        });
    }
    listen(
        sinceInput,
        'change',
        () => void save({ sinceMode: sinceInput.value }),
    );
    listen(
        confirmInput,
        'change',
        () => void save({ confirmBeforeRun: Boolean(confirmInput.checked) }),
    );
    listen(addOriginButton, 'click', () => void addOrigin());
    listen(resetButton, 'click', () => void reset());
    listen(repairButton, 'click', () => void repair());
    return Object.freeze({
        load,
        save,
        reset,
        readSettings,
        renderRun,
        addOrigin,
        removeOrigin,
        repair,
        dispose,
    });
}

if (globalThis.document && globalThis.chrome?.storage) {
    void createOptionsController({
        document: globalThis.document,
        chromeApi: globalThis.chrome,
    }).load();
}
