import {
    DATA_TYPE_LABELS,
    PRESET_LABELS,
    applyPreset,
    detectPreset,
    normalizeSettings,
    requireValidSettings,
    validateSettings,
    settingsEqual,
    SETTINGS_INVALID_MESSAGE,
} from '../lib/settings.js';
import { FILTERABLE_TYPES, GLOBAL_TYPES } from '../lib/cleaner.js';
import { hasValidOperationId } from '../lib/run-state.js';
import { toRunViewModel, renderTypeResults } from '../lib/view-model.js';
import {
    observeRuntimeState,
    sendRuntimeMessage as sendMessage,
} from '../lib/runtime-state.js';

const TYPE_INPUTS = '[data-type]';
const SINCE_LABELS = Object.freeze({
    all: '全期間',
    hour: '過去1時間',
    day: '過去24時間',
    week: '過去1週間',
});

function byId(documentRef, id) {
    return documentRef.getElementById(id);
}

function setDisabled(elements, disabled) {
    for (const element of elements) element.disabled = disabled;
}

function selectedFilterableLabels(settings) {
    return FILTERABLE_TYPES.filter((type) => settings.dataTypes[type]).map(
        (type) => DATA_TYPE_LABELS[type],
    );
}

function confirmationText(mode, settings) {
    const presetId = detectPreset(settings);
    const preset = PRESET_LABELS[presetId] || PRESET_LABELS.custom;
    const selectedCount = Object.values(settings.dataTypes).filter(
        Boolean,
    ).length;
    const preservedCount = settings.preservedOrigins.length;
    const filterableLabels = selectedFilterableLabels(settings);
    const globalLabels = GLOBAL_TYPES.filter(
        (type) => settings.dataTypes[type],
    ).map((type) => DATA_TYPE_LABELS[type]);
    const preservedText =
        preservedCount === 0
            ? 'ログイン維持サイトは0件です。'
            : filterableLabels.length === 0
              ? `ログイン維持サイトは${preservedCount}件ですが、現在の選択ではログイン維持リストは適用されません。`
              : `ログイン維持サイト${preservedCount}件を${filterableLabels.join('・')}${filterableLabels.length === 1 ? 'にのみ' : 'に'}適用します。`;
    const safeText =
        presetId === 'safe'
            ? '安全プリセットではCookieとフォームデータは削除対象に選ばれていません。'
            : '';
    const globalText =
        globalLabels.length > 0
            ? `${globalLabels.join('・')}はログイン維持リストに関係なく全体削除されます。`
            : '';
    const cookieScopeText =
        preservedCount > 0 && settings.dataTypes.cookies
            ? 'Cookieの維持範囲はregistrable domain全体に及ぶ場合があります。'
            : '';
    const closeText =
        mode === 'delete_and_close'
            ? '列挙可能な通常・ポップアップウィンドウを閉じます。シークレットウィンドウは閉じません。シークレットからは削除のみを選択してください。'
            : 'ウィンドウは閉じません。';
    return `${preset} / ${selectedCount}項目 / ${SINCE_LABELS[settings.sinceMode]}。${preservedText}${safeText}${globalText}${cookieScopeText}${closeText}完全も期間と維持リストを適用します。同期Cookieは再生成される場合があります。シークレット・保護されたアプリ・拡張機能データ、パスワード・ブックマーク・ファイル本体は対象外です。`;
}

export function createPopupController({
    document: documentRef,
    chromeApi,
    windowRef = globalThis.window,
} = {}) {
    const runCloseButton = byId(documentRef, 'run-close');
    const runDeleteButton = byId(documentRef, 'run-delete');
    const confirmButton = byId(documentRef, 'confirm-run');
    const cancelButton = byId(documentRef, 'cancel-run');
    const acknowledgeButton = byId(documentRef, 'acknowledge');
    const settingsInputs = [...documentRef.querySelectorAll(TYPE_INPUTS)];
    const presetButtons = [...documentRef.querySelectorAll('[data-preset]')];
    const sinceInput = byId(documentRef, 'since-mode');
    const confirmInput = byId(documentRef, 'confirm-before-run');
    const statusBox = byId(documentRef, 'run-status');
    const statusLabel = byId(documentRef, 'status-label');
    const statusSummary = byId(documentRef, 'status-summary');
    const reasonList = byId(documentRef, 'reason-list');
    const errorMessage = byId(documentRef, 'error-message');
    const messageBox = byId(documentRef, 'message');
    const inlineConfirm = byId(documentRef, 'inline-confirm');
    const presetLabel = byId(documentRef, 'preset-label');
    const preservedCount = byId(documentRef, 'preserved-count');
    const editPreservedButton = byId(documentRef, 'edit-preserved');
    let currentRun = null;
    let currentSettings = normalizeSettings();
    let pendingRequest = null;
    let busy = false;
    let runTimeout;
    let preparing = false;
    let saving = 0;
    let saveError = false;
    let invalidSettings = false;
    let editGeneration = 0;
    let runStateGeneration = 0;
    let runtimeState = { known: false, inFlight: false };
    let disposed = false;
    const listeners = [];
    function listen(element, event, callback) {
        if (!element) return;
        element.addEventListener(event, callback);
        listeners.push(() => element.removeEventListener(event, callback));
    }
    let settingsWriteTail = Promise.resolve();

    function enqueueSettingsWrite(task) {
        const run = settingsWriteTail.then(task, task);
        settingsWriteTail = run.catch(() => undefined);
        return run;
    }

    function showMessage(text) {
        messageBox.textContent = text;
    }

    function readSettingsPatch() {
        const dataTypes = {};
        for (const input of settingsInputs)
            dataTypes[input.dataset.type] = Boolean(input.checked);
        return {
            dataTypes,
            sinceMode: sinceInput.value,
            confirmBeforeRun: Boolean(confirmInput.checked),
        };
    }

    function readSettings() {
        return normalizeSettings({
            ...readSettingsPatch(),
            preservedOrigins: currentSettings.preservedOrigins,
        });
    }

    function saveSettings(patch = readSettingsPatch()) {
        const capturedPatch = {
            ...patch,
            ...(patch.dataTypes ? { dataTypes: { ...patch.dataTypes } } : {}),
        };
        return enqueueSettingsWrite(async () => {
            const saved = await chromeApi.storage.local.get('settings');
            const latest = requireValidSettings(saved.settings);
            const settings = requireValidSettings({
                ...latest,
                ...capturedPatch,
                dataTypes: capturedPatch.dataTypes
                    ? { ...latest.dataTypes, ...capturedPatch.dataTypes }
                    : latest.dataTypes,
                preservedOrigins: latest.preservedOrigins,
            });
            await chromeApi.storage.local.set({ settings });
            currentSettings = settings;
            return settings;
        });
    }

    function renderSettings(settings) {
        currentSettings = normalizeSettings(settings);
        for (const input of settingsInputs)
            input.checked = currentSettings.dataTypes[input.dataset.type];
        sinceInput.value = currentSettings.sinceMode;
        confirmInput.checked = currentSettings.confirmBeforeRun;
        const presetId = detectPreset(currentSettings);
        if (presetLabel)
            presetLabel.textContent =
                PRESET_LABELS[presetId] || PRESET_LABELS.custom;
        for (const button of presetButtons) {
            const active = button.dataset.preset === presetId;
            button.setAttribute('aria-pressed', String(active));
        }
        if (preservedCount)
            preservedCount.textContent = String(
                currentSettings.preservedOrigins.length,
            );
    }

    function hasSelectedDataType() {
        return settingsInputs.some((input) => Boolean(input.checked));
    }

    function renderRun(lastRun) {
        currentRun = lastRun || null;
        const model = toRunViewModel(lastRun, runtimeState);
        renderTypeResults(documentRef, model);
        statusLabel.textContent = model.label;
        statusSummary.textContent = model.summary;
        statusBox.className = `status ${model.tone}`;
        reasonList.replaceChildren();
        for (const reason of model.reasons) {
            const item = documentRef.createElement('li');
            item.textContent = reason.text;
            reasonList.append(item);
        }
        errorMessage.textContent = model.errorMessage || '';
        acknowledgeButton.hidden = !model.showRecovery;
        const settingsDisabled =
            busy || preparing || invalidSettings || !model.canRun;
        // A failed save is resolved by the next run request, which shows the
        // stored values first; disabling the buttons here would never recover.
        const runDisabled =
            settingsDisabled || saving > 0 || !hasSelectedDataType();
        acknowledgeButton.disabled = busy || !model.showRecovery;
        confirmButton.disabled = runDisabled;
        setDisabled(
            [...settingsInputs, ...presetButtons, sinceInput, confirmInput],
            settingsDisabled,
        );
        setDisabled([runCloseButton, runDeleteButton], runDisabled);
        if (editPreservedButton) editPreservedButton.disabled = busy;
    }

    async function persistSettingsAndRefresh(patch) {
        invalidateConfirmation();
        saving++;
        renderRun(currentRun);
        try {
            const settings = await saveSettings(patch);
            saveError = false;
            renderSettings(settings);
        } catch {
            saveError = true;
            showMessage(
                '設定を保存できませんでした。変更は反映されていません。保存済みの設定を確認してから実行してください。',
            );
        } finally {
            saving--;
            await observer.refresh();
            renderRun(currentRun);
        }
    }

    function invalidateConfirmation() {
        editGeneration++;
        if (pendingRequest)
            showMessage(
                '設定が変わりました。もう一度実行内容を確認してください。',
            );
        setConfirmationVisible(false);
    }

    function setConfirmationVisible(visible, request = null) {
        pendingRequest = visible ? request : null;
        inlineConfirm.hidden = !visible;
        confirmButton.hidden = !visible;
        cancelButton.hidden = !visible;
        if (visible)
            inlineConfirm.textContent = confirmationText(
                request.mode,
                request.settings,
            );
        else inlineConfirm.textContent = '';
    }

    async function latestSettings() {
        await settingsWriteTail;
        if (saveError)
            throw new Error('設定を保存できていません。再度保存してください。');
        const saved = await chromeApi.storage.local.get('settings');
        return requireValidSettings(saved.settings);
    }

    function holdIfRunStateChanged(generation) {
        if (
            disposed ||
            invalidSettings ||
            generation !== runStateGeneration ||
            !toRunViewModel(currentRun, runtimeState).canRun
        ) {
            setConfirmationVisible(false);
            showMessage(
                '状態が変わったため実行を保留しました。状態と実行内容をもう一度確認してください。',
            );
            return true;
        }
        return false;
    }

    async function execute(mode, effectiveSettings = null) {
        if (
            busy ||
            disposed ||
            !toRunViewModel(currentRun, runtimeState).canRun ||
            invalidSettings
        )
            return;
        busy = true;
        const epoch = editGeneration;
        const stateGeneration = runStateGeneration;
        setConfirmationVisible(false);
        renderRun(currentRun);
        try {
            const settings = await latestSettings();
            if (holdIfRunStateChanged(stateGeneration)) return;
            if (
                disposed ||
                epoch !== editGeneration ||
                (effectiveSettings &&
                    !settingsEqual(settings, effectiveSettings))
            ) {
                showMessage(
                    'SETTINGS_CHANGED: 設定が変わりました。もう一度確認してください。',
                );
                return;
            }
            let initiatorWindowId = null;
            if (mode === 'delete_and_close') {
                const currentWindow = await chromeApi.windows.getCurrent();
                if (!Number.isInteger(currentWindow?.id))
                    throw new Error('開始元ウィンドウを取得できません。');
                initiatorWindowId = currentWindow.id;
            }
            if (disposed || epoch !== editGeneration) return;
            if (holdIfRunStateChanged(stateGeneration)) return;
            showMessage('処理を開始しました。');
            const request = sendMessage(chromeApi, {
                type: 'RUN_SECURE_CLOSE',
                mode,
                settings,
                initiatorWindowId,
            });
            const timeout = new Promise((resolve) => {
                runTimeout = windowRef.setTimeout(
                    () => resolve({ ok: false, code: 'UI_TIMEOUT' }),
                    90_000,
                );
            });
            const response = await Promise.race([request, timeout]);
            if (response?.code === 'UI_TIMEOUT')
                showMessage(
                    '応答待ちがタイムアウトしました。処理継続中か、終了処理へ移行済みです。',
                );
            else if (response?.code === 'RECOVERY_REQUIRED')
                showMessage('前回の中断状態を確認してください。');
            else if (!response?.ok)
                showMessage(`処理結果: ${response?.code || '失敗'}`);
            else showMessage('処理結果を保存しました。');
        } catch (error) {
            showMessage(error.message || '処理を開始できません。');
        } finally {
            windowRef.clearTimeout?.(runTimeout);
            busy = false;
            await observer.refresh();
            renderRun(currentRun);
        }
    }

    async function requestRun(mode) {
        if (
            !toRunViewModel(currentRun, runtimeState).canRun ||
            busy ||
            preparing ||
            invalidSettings ||
            disposed
        )
            return;
        setConfirmationVisible(false);
        const displayedSettings = readSettings();
        preparing = true;
        const epoch = editGeneration;
        const stateGeneration = runStateGeneration;
        renderRun(currentRun);
        let request = null;
        try {
            await settingsWriteTail;
            if (saveError) {
                // Never run with an edit the user may believe was saved: show
                // the stored values and require a second, informed request.
                const saved = await chromeApi.storage.local.get('settings');
                const stored = requireValidSettings(saved.settings);
                if (disposed || epoch !== editGeneration) return;
                renderSettings(stored);
                saveError = false;
                invalidateConfirmation();
                showMessage(
                    '保存できなかった変更は反映されていません。表示中の保存済み設定を確認し、もう一度操作してください。',
                );
                return;
            }
            const settings = await latestSettings();
            if (holdIfRunStateChanged(stateGeneration)) return;
            if (disposed || epoch !== editGeneration) return;
            renderSettings(settings);
            if (!settingsEqual(displayedSettings, settings)) {
                invalidateConfirmation();
                showMessage(
                    '設定が変わりました。更新された削除対象を確認し、もう一度操作してください。',
                );
                return;
            }
            if (!Object.values(settings.dataTypes).some(Boolean)) {
                showMessage('少なくとも1項目を選択してください。');
                return;
            }
            request = { mode, settings };
            if (settings.confirmBeforeRun)
                setConfirmationVisible(true, request);
        } catch (error) {
            showMessage(error.message || '設定を読み込めません。');
        } finally {
            preparing = false;
            renderRun(currentRun);
        }
        if (request && !request.settings.confirmBeforeRun)
            await execute(mode, request.settings);
    }

    async function acknowledge() {
        if (
            !currentRun ||
            busy ||
            !toRunViewModel(currentRun, runtimeState).showRecovery
        )
            return;
        busy = true;
        renderRun(currentRun);
        try {
            const request = hasValidOperationId(currentRun.operationId)
                ? {
                      type: 'ACKNOWLEDGE_RECOVERY',
                      operationId: currentRun.operationId,
                  }
                : {
                      type: 'ACKNOWLEDGE_DAMAGED_RECOVERY',
                      snapshot: JSON.stringify(currentRun),
                  };
            const response = await sendMessage(chromeApi, request);
            showMessage(
                response?.ok
                    ? '中断状態を確認済みにしました。'
                    : `確認できません: ${response?.code || '失敗'}`,
            );
        } catch {
            showMessage('状態の確認を送信できません。');
        } finally {
            busy = false;
            await observer.refresh();
            renderRun(currentRun);
        }
    }

    const observer = observeRuntimeState({
        chromeApi,
        windowRef,
        onDispose: dispose,
        onSettingsChange(raw) {
            if (!settingsEqual(currentSettings, raw)) invalidateConfirmation();
        },
        onState(state) {
            runtimeState = state;
            if (!toRunViewModel(state.lastRun, state).canRun) {
                // A later successful lookup must not revive an older request.
                // This only invalidates preparation; dispatched work continues.
                runStateGeneration++;
                setConfirmationVisible(false);
            }
            if (state.known) {
                const validation = validateSettings(state.rawSettings);
                invalidSettings = !validation.ok;
                if (validation.ok) {
                    if (
                        pendingRequest &&
                        !settingsEqual(
                            pendingRequest.settings,
                            validation.settings,
                        )
                    )
                        invalidateConfirmation();
                    renderSettings(validation.settings);
                } else {
                    invalidateConfirmation();
                    showMessage(SETTINGS_INVALID_MESSAGE);
                }
            }
            renderRun(state.lastRun);
        },
    });
    async function load() {
        await observer.refresh();
    }
    function dispose() {
        if (disposed) return;
        disposed = true;
        invalidateConfirmation();
        windowRef.clearTimeout?.(runTimeout);
        for (const remove of listeners) remove();
        observer.dispose();
    }

    for (const input of settingsInputs) {
        listen(
            input,
            'change',
            () =>
                void persistSettingsAndRefresh({
                    dataTypes: { [input.dataset.type]: Boolean(input.checked) },
                }),
        );
    }
    for (const button of presetButtons) {
        listen(button, 'click', () => {
            invalidateConfirmation();
            try {
                renderSettings(
                    applyPreset(readSettings(), button.dataset.preset),
                );
                void persistSettingsAndRefresh({
                    dataTypes: { ...currentSettings.dataTypes },
                });
            } catch (error) {
                showMessage(error.message || 'プリセットを適用できません。');
            }
        });
    }
    listen(
        sinceInput,
        'change',
        () => void persistSettingsAndRefresh({ sinceMode: sinceInput.value }),
    );
    listen(
        confirmInput,
        'change',
        () =>
            void persistSettingsAndRefresh({
                confirmBeforeRun: Boolean(confirmInput.checked),
            }),
    );
    listen(runCloseButton, 'click', () => void requestRun('delete_and_close'));
    listen(runDeleteButton, 'click', () => void requestRun('delete_only'));
    listen(confirmButton, 'click', () => {
        if (pendingRequest)
            void execute(pendingRequest.mode, pendingRequest.settings);
    });
    listen(cancelButton, 'click', () => setConfirmationVisible(false));
    listen(acknowledgeButton, 'click', () => void acknowledge());
    listen(editPreservedButton, 'click', () => {
        if (typeof chromeApi.runtime.openOptionsPage === 'function')
            void chromeApi.runtime.openOptionsPage();
    });

    return Object.freeze({
        load,
        renderRun,
        readSettings,
        execute,
        requestRun,
        dispose,
    });
}

if (globalThis.document && globalThis.chrome?.runtime) {
    void createPopupController({
        document: globalThis.document,
        chromeApi: globalThis.chrome,
    }).load();
}
