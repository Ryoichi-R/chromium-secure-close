import { DATA_TYPE_KEYS, DATA_TYPE_LABELS } from './settings.js';
import {
    hasValidOperationId,
    isBlockingStatus,
    normalizePartialReasons,
    STATUS,
} from './run-state.js';

const STATUS_LABELS = Object.freeze({
    [STATUS.NO_SELECTION]: '対象未選択',
    [STATUS.DELETING]: '削除処理中断の可能性',
    [STATUS.DELETE_COMPLETED]: '削除完了・終了未確認',
    [STATUS.CLOSING_REQUESTED]: 'ウィンドウ終了処理中断の可能性',
    [STATUS.CLOSING_FINAL_EXPECTED]: 'ウィンドウの終了処理へ移行（完了未確認）',
    [STATUS.OK]: '完了',
    [STATUS.PARTIAL]: '一部完了・要確認',
    [STATUS.ERROR]: 'エラー',
    [STATUS.INTERRUPTED_UNKNOWN]: '中断・結果不明',
});

const REASON_LABELS = Object.freeze({
    browsing_data_partial:
        '閲覧データの一部だけが削除されました。未実行または失敗した項目を確認してください。',
    enumerate_failed: 'ウィンドウ列挙に失敗しました。',
    initiator_window_missing:
        '開始元ウィンドウが消えたため、残りから終了対象を選びました。',
    no_stable_target: '削除前後で共通する安定した終了対象がありませんでした。',
    window_close_failed:
        '一部のウィンドウ終了要求が失敗またはタイムアウトしました。',
    verification_failed: '終了後の確認ができないか、対象が残っています。',
    recovery_terminalized: '中断状態を確認済みとして確定しました。',
});

function safeCount(value) {
    return Array.isArray(value) ? value.length : 0;
}

function safeMessage(value) {
    return typeof value === 'string' ? value.slice(0, 240) : '';
}

function formatRunTimestamp(value) {
    if (typeof value !== 'string') return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (part) => String(part).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function reasonMessages(reasons) {
    return normalizePartialReasons(reasons).map((reason) => ({
        code: reason,
        text: REASON_LABELS[reason] || '処理の一部を確認してください。',
    }));
}

function baseRunViewModel(lastRun) {
    if (!lastRun) {
        return {
            status: null,
            label: '前回の実行結果はありません。',
            summary: '対象を選択して実行してください。',
            timestamp: null,
            tone: 'neutral',
            canRun: true,
            showRecovery: false,
            reasons: [],
            closedCount: 0,
            skippedCount: 0,
            failedCount: 0,
        };
    }
    const status = STATUS_LABELS[lastRun.status]
        ? lastRun.status
        : STATUS.ERROR;
    const reasons = reasonMessages(lastRun.partialReasons);
    if (isBlockingStatus(status) && !hasValidOperationId(lastRun.operationId)) {
        reasons.push({
            code: 'damaged_operation_id',
            text: '中断記録の操作IDが破損しています。内容を確認して「状態を確認済みにする」を押すと、再削除せずに中断状態を解除します。',
        });
    }
    const completedTypeCount = safeCount(lastRun.completedTypes);
    if (
        completedTypeCount > 0 &&
        (status === STATUS.DELETING || status === STATUS.INTERRUPTED_UNKNOWN)
    ) {
        reasons.push({
            code: 'partial_deletion_possible',
            text: '削除処理が中断される前に、一部の閲覧データが削除済みの可能性があります。',
        });
    }
    const closedCount = safeCount(lastRun.closedWindowIds);
    const skippedCount = safeCount(lastRun.skippedWindowIds);
    const failedCount = safeCount(lastRun.failedWindowIds);
    const timestamp = formatRunTimestamp(
        lastRun.startedAt || lastRun.updatedAt,
    );
    const blocking = isBlockingStatus(status);
    const warning =
        blocking ||
        status === STATUS.PARTIAL ||
        status === STATUS.ERROR ||
        status === STATUS.INTERRUPTED_UNKNOWN ||
        (status === STATUS.CLOSING_FINAL_EXPECTED &&
            (reasons.length > 0 || lastRun.pendingWindowIds?.length > 0));
    const summaryParts = [
        timestamp
            ? `前回 ${timestamp} — ${STATUS_LABELS[status]}`
            : STATUS_LABELS[status],
    ];
    if (
        status === STATUS.CLOSING_FINAL_EXPECTED &&
        lastRun.pendingWindowIds?.length
    )
        summaryParts.push(
            '終了要求を受け付けました。ページに離脱確認が表示されている場合は応答してください。',
        );
    if (lastRun.requestedTypes?.length)
        summaryParts.push(`${lastRun.requestedTypes.length}項目の削除処理`);
    if (closedCount) summaryParts.push(`${closedCount}ウィンドウ終了要求`);
    if (skippedCount)
        summaryParts.push(
            `削除中に開かれたため閉じなかったウィンドウ ${skippedCount} 件`,
        );
    if (failedCount) summaryParts.push(`失敗 ${failedCount} 件`);
    return {
        status,
        label: STATUS_LABELS[status],
        summary: summaryParts.join(' / '),
        timestamp: timestamp || null,
        tone: warning ? 'warning' : 'success',
        canRun: !blocking,
        showRecovery: blocking,
        reasons,
        closedCount,
        skippedCount,
        failedCount,
        completedTypeCount,
        errorMessage: safeMessage(lastRun.errorMessage),
        operationId:
            typeof lastRun.operationId === 'string'
                ? lastRun.operationId
                : null,
    };
}

export { STATUS_LABELS, REASON_LABELS };

export function toRunViewModel(
    lastRun,
    { known = true, inFlight = false } = {},
) {
    const model = baseRunViewModel(lastRun);
    const knownTypes = (value) =>
        DATA_TYPE_KEYS.filter(
            (type) => Array.isArray(value) && value.includes(type),
        );
    const requested = knownTypes(lastRun?.requestedTypes);
    const recorded = ['completedTypes', 'failedTypes', 'notAttemptedTypes'].map(
        (field) => knownTypes(lastRun?.[field]),
    );
    const groups = { completed: [], failed: [], notAttempted: [], unknown: [] };
    for (const type of new Set([...requested, ...recorded.flat()])) {
        const matches = recorded.map((types) => types.includes(type));
        const count = matches.filter(Boolean).length;
        const group =
            count !== 1 ||
            (Array.isArray(lastRun?.requestedTypes) &&
                !requested.includes(type))
                ? 'unknown'
                : matches[0]
                  ? 'completed'
                  : matches[1]
                    ? 'failed'
                    : 'notAttempted';
        groups[group].push(DATA_TYPE_LABELS[type]);
    }
    model.results = [
        { label: '完了確認', types: groups.completed },
        { label: '失敗・結果不明', types: groups.failed },
        { label: '未実行', types: groups.notAttempted },
        {
            label: inFlight && known ? '処理中・結果未確認' : '結果未確認',
            types: groups.unknown,
        },
    ];
    model.resultNote =
        lastRun &&
        (!requested.length ||
            ['completedTypes', 'failedTypes', 'notAttemptedTypes'].some(
                (field) => !Array.isArray(lastRun[field]),
            ))
            ? '結果記録が不足しています。記録のない項目の削除完了は確認できません。'
            : '';
    model.completedTypeCount = groups.completed.length;
    if (!known || inFlight) {
        model.label = known ? '処理中' : '状態を確認できません';
        model.summary = known
            ? '実行中です。完了を待ってください。'
            : '実行を保留しています。画面を開き直して状態を確認してください。';
        model.canRun = false;
        model.showRecovery = false;
        model.tone = 'warning';
    }
    return model;
}

export function renderTypeResults(documentRef, model) {
    const list = documentRef.getElementById('type-results');
    if (!list) return;
    list.replaceChildren();
    for (const group of model.results) {
        if (!group.types.length) continue;
        const item = documentRef.createElement('li');
        item.textContent = group.label + ': ' + group.types.join('・');
        list.append(item);
    }
    if (model.resultNote) {
        const item = documentRef.createElement('li');
        item.textContent = model.resultNote;
        list.append(item);
    }
}
