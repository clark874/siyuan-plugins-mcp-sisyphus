import { z } from 'zod';
import { stringifyToolJson } from '../tools/internal/json-serialization';

const MIN_RESPONSE_BYTES = 2048;
const MAX_RESPONSE_BYTES = 1_048_576;
const maxBytesSchema = z.number().int().min(MIN_RESPONSE_BYTES).max(MAX_RESPONSE_BYTES).optional();

export const RESPONSE_BUDGET_PROPERTY = {
    type: 'integer',
    minimum: MIN_RESPONSE_BYTES,
    maximum: MAX_RESPONSE_BYTES,
    description: '此调用的 JSON 响应字节预算。超额时返回截断标记与关键安全回执；不限制内核读取量。',
};

export function readResponseBudget(value: unknown): number | undefined {
    return z.object({ maxBytes: maxBytesSchema }).parse({ maxBytes: value }).maxBytes;
}

const RECEIPT_FIELDS = [
    'preflightState', 'ready', 'lastConfirmedStage', 'resumable', 'snapshotId', 'issuedRequestId', 'requestId', 'transactionState', 'preconditionField', 'stateHash', 'structureHash',
    'valueHash', 'manifestHash', 'sourceHash', 'hashPrefixLength', 'leaseExpiresAt', 'previousHash', 'resultHash',
    'expectedField', 'ledgerState', 'revalidateRequired', 'type', 'code', 'detailCode',
    'action', 'success', 'validateOnly', 'writeSafetyMode', 'writeSafetyGuaranteed', 'writeAttempted', 'writeExecuted',
    'autoCheckpointRequired', 'replayed', 'id', 'blockId', 'targetId', 'documentId', 'projectId',
] as const;

function asRecord(value: unknown) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function pickReceipt(value: unknown, includeMessage = false): Record<string, unknown> {
    const object = asRecord(value) ?? {};
    return Object.fromEntries((includeMessage ? [...RECEIPT_FIELDS, 'message'] : RECEIPT_FIELDS)
        .filter((key) => typeof object[key] === 'boolean' || typeof object[key] === 'number'
            || key === 'writeExecuted' && object[key] === null
            || typeof object[key] === 'string' && Buffer.byteLength(object[key] as string) <= (key === 'message' ? 320 : 220))
        .map((key) => [key, object[key]]));
}

export function applyResponseBudget<T extends {
    content: Array<{ type: string; text?: string }>;
    structuredContent?: unknown;
}>(result: T, maxBytes: number | undefined): T {
    if (maxBytes === undefined) return result;
    const originalBytes = Math.max(
        result.structuredContent ? Buffer.byteLength(stringifyToolJson(result.structuredContent)) : 0,
        result.content.reduce((sum, item) => sum + Buffer.byteLength(item.text ?? stringifyToolJson(item)), 0),
    );
    if (originalBytes <= maxBytes) return result;

    let payload = asRecord(result.structuredContent);
    if (!payload && result.content[0]?.text) {
        try { payload = asRecord(JSON.parse(result.content[0].text)); }
        catch { /* 非 JSON 文本只返回截断标记。 */ }
    }
    const budget = {
        truncated: true,
        responseBudget: {
            maxBytes,
            originalBytes,
            hint: '超额正文已省略。读取请缩小原查询的窗口。写入请先按回执核对，勿为取回正文重发写入。',
        },
    };
    const safety = asRecord(payload?.safety);
    const checkpoint = asRecord(payload?.autoCheckpoint ?? safety?.autoCheckpoint);
    const autoCheckpoint = checkpoint && typeof checkpoint.tag === 'string' && Buffer.byteLength(checkpoint.tag) <= 160
        && typeof checkpoint.snapshotId === 'string' && /^[0-9a-f]{40}$/u.test(checkpoint.snapshotId)
        && (checkpoint.scope === 'documents' || checkpoint.scope === 'workspace')
        ? { tag: checkpoint.tag, snapshotId: checkpoint.snapshotId, scope: checkpoint.scope,
            documentCount: Array.isArray(checkpoint.documentIds) ? checkpoint.documentIds.length : undefined }
        : undefined;
    const reduced = {
        ...(payload?.credentials ? { credentials: payload.credentials } : {}),
        ...(payload?.receiptQuery ? { receiptQuery: payload.receiptQuery } : {}),
        ...(autoCheckpoint ? { autoCheckpoint } : {}),
        ...(payload?.error ? { error: pickReceipt(payload.error, true) } : {}),
        ...(payload?.safety ? { safety: pickReceipt(payload.safety) } : {}),
        ...pickReceipt(payload),
    };
    // 调用路径中的凭据与回执字段是短值。遇到扩展自定义结果时，逐组保留能装入预算的字段。
    const bounded: Record<string, unknown> = { ...budget };
    for (const [key, value] of Object.entries(reduced)) {
        const next = { ...bounded, [key]: value };
        if (Buffer.byteLength(stringifyToolJson(next)) <= maxBytes) bounded[key] = value;
    }
    return {
        ...result,
        structuredContent: bounded,
        content: [{ type: 'text', text: stringifyToolJson(bounded) }],
    };
}
