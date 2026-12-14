import { hasExplicitSqlProjection } from '@/tools/search/sql-builder';
import type { ToolCategory } from './config';
import type { ToolResult } from '@/tools/internal/shared';
import { stringifyToolJson } from '@/tools/internal/json-serialization';

interface SlimContext {
    category: ToolCategory;
    action: string;
    sql?: string;
}

const SUCCESS_KEEP_KEYS = new Set([
    'success',
    'id',
    'ids',
    'targetId',
    'name',
    'title',
    'label',
    'oldLabel',
    'newLabel',
    'path',
    'paths',
    'from',
    'to',
    'fromID',
    'toID',
    'fromIDs',
    'toIDs',
    'notebook',
    'permission',
    'avID',
    'blockID',
    'keyID',
    'columnID',
    'rowID',
    'srcIDs',
    'count',
    'changed',
    'editsApplied',
    'replacements',
    'created',
    'updated',
    'removed',
    'overwritten',
    'folded',
    'partial',
    'reason',
    'warning',
    'skippedComplexBlocks',
    'recommendedTools',
    'safety',
    'deadRefs',
    'referenceCheck',
    'markdownWarnings',
]);

const TOP_LEVEL_DROP_KEYS = new Set([
    'action',
    'dataType',
    'previousID',
    'nextID',
    'parentID',
    'prepared',
    'materialized',
    'insertedAfter',
    'semantics',
    'sourceAvID',
    'iconHint',
    'showing',
    'contentLength',
    'returnedTotal',
    'returnedPageCount',
    'returnedHasNextPage',
    'kernelMatchedBlockCount',
    'kernelMatchedRootCount',
    'kernelPageCount',
    'kernelHasNextPage',
    'pagingHint',
    'paginationMode',
    'resolvedArgs',
    'totalRows',
    'matchedBlockCount',
    'matchedRootCount',
    'returnedHasNextPage',
    'returnedPageCount',
    'returnedTotal',
]);

const ITEM_DROP_KEYS = new Set([
    'markdown',
    'content',
    'blockPath',
    'rootID',
    'root_id',
    'parentID',
    'parent_id',
    'box',
    'ial',
    'sort',
    'sortMode',
    'icon',
    'newFlashcardCount',
    'dueFlashcardCount',
]);

const CONTENT_VALUE_ARRAY_KEYS = new Set([
    'mSelect',
    'mAsset',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createTextResult(result: ToolResult, value: unknown): ToolResult {
    const first = result.content[0];
    return {
        ...result,
        content: [{ ...(first ?? { type: 'text' as const }), type: 'text', text: stringifyToolJson(value) }],
    };
}

function shouldBypassSlimming(ctx: SlimContext): boolean {
    return ctx.category === 'extension'
        || ctx.category === 'timeline'
        || ctx.action === 'help'
        || ctx.category === 'fs' && ['write_atoms', 'link_knowledge'].includes(ctx.action)
        || (ctx.category === 'system' && ctx.action === 'conf');
}

function slimError(error: Record<string, unknown>): Record<string, unknown> {
    const allowed = new Set([
        'type',
        'code',
        'message',
        'fields',
        'diagnostics',
        'blockingDiagnostics',
        'suggestions',
        'hint',
        'issuedRequestId',
        'detailCode',
        'blockId',
        'documentId',
        'notebook',
        'current_permission',
        'required_permission',
        'validActions',
        'validTopics',
        'topic',
    ]);
    return Object.fromEntries(Object.entries(error).filter(([key]) => allowed.has(key)));
}

function slimSearchLikeItem(item: Record<string, unknown>, ctx?: SlimContext): Record<string, unknown> {
    const slimmed: Record<string, unknown> = {};
    for (const key of ['id', 'type', 'subtype', 'hPath', 'path', 'notebookName']) {
        if (item[key] !== undefined) slimmed[key] = item[key];
    }
    if (ctx?.category === 'search') {
        for (const key of ['duplicateSources', 'contentOmittedChars', 'markdownOmittedChars']) {
            if (item[key] !== undefined) slimmed[key] = item[key];
        }
    }

    if (item.plainContent !== undefined) {
        slimmed.plainContent = item.plainContent;
    } else if (item.excerpt !== undefined) {
        slimmed.excerpt = item.excerpt;
    } else if (item.content !== undefined) {
        slimmed.content = item.content;
    }

    return Object.keys(slimmed).length > 0 ? slimmed : slimGenericItem(item, undefined, ctx);
}

function slimGenericItem(item: Record<string, unknown>, parentKey?: string, ctx?: SlimContext): Record<string, unknown> {
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(item)) {
        const preservesDatabaseValue = key === 'content'
            && ctx?.category === 'av'
            && parentKey !== undefined
            && CONTENT_VALUE_ARRAY_KEYS.has(parentKey);
        if (ITEM_DROP_KEYS.has(key) && !preservesDatabaseValue) continue;
        next[key] = slimValue(value, key, ctx);
    }
    return next;
}

function looksLikeSearchItem(item: Record<string, unknown>): boolean {
    return item.plainContent !== undefined
        || item.excerpt !== undefined
        || item.rootID !== undefined
        || item.root_id !== undefined
        || item.blockPath !== undefined;
}

function slimValue(value: unknown, parentKey?: string, ctx?: SlimContext): unknown {
    if (Array.isArray(value)) {
        return value.map((item) => {
            if (!isRecord(item)) return slimValue(item, parentKey, ctx);
            return looksLikeSearchItem(item) ? slimSearchLikeItem(item, ctx) : slimGenericItem(item, parentKey, ctx);
        });
    }
    if (!isRecord(value)) return value;
    return slimObject(value, ctx ?? { category: 'system', action: 'unknown' });
}

function slimUiRefresh(value: unknown): unknown {
    if (!isRecord(value)) return undefined;
    if ('partialFailure' in value) {
        return { partialFailure: value.partialFailure };
    }
    return undefined;
}

function slimSuccessObject(payload: Record<string, unknown>, ctx: SlimContext): Record<string, unknown> {
    const next: Record<string, unknown> = {};
    for (const key of SUCCESS_KEEP_KEYS) {
        if (payload[key] !== undefined) next[key] = payload[key];
    }

    const uiRefresh = slimUiRefresh(payload.uiRefresh);
    if (uiRefresh !== undefined) next.uiRefresh = uiRefresh;

    return Object.keys(next).length > 0 ? next : payload;
}

function slimObject(payload: Record<string, unknown>, ctx: SlimContext): Record<string, unknown> {
    if (payload.preflightState || payload.receiptQuery || payload.action === 'compile_milestone') return payload;
    if (isRecord(payload.error)) {
        if (ctx.category === 'file' && isRecord(payload.approval)) return { ...payload, error: slimError(payload.error) };
        return { error: slimError(payload.error), ...(isRecord(payload.safety) ? { safety: payload.safety } : {}) };
    }

    if (payload.success === true) {
        return slimSuccessObject(payload, ctx);
    }

    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload)) {
        if (key === 'uiRefresh') {
            const uiRefresh = slimUiRefresh(value);
            if (uiRefresh !== undefined) next.uiRefresh = uiRefresh;
            continue;
        }
        if ((key === 'nextWindow' || key === 'nextCall') && isRecord(value)) {
            next[key] = value;
            continue;
        }
        if (ctx.category === 'document' && ctx.action === 'get_outline'
            && key === 'outline' && typeof payload.returnedHeadingCount === 'number') {
            next.outline = value;
            continue;
        }
        const describesFallbackPaging = payload.paginationMode === 'keyword_or_first_window'
            && (key === 'paginationMode' || key === 'pagingHint');
        if (TOP_LEVEL_DROP_KEYS.has(key) && !describesFallbackPaging) continue;
        next[key] = slimValue(value, key, ctx);
    }

    return next;
}

export function slimToolResult(result: ToolResult, ctx: SlimContext): ToolResult {
    if (shouldBypassSlimming(ctx)) return result;

    const first = result.content[0];
    if (!first || first.type !== 'text') return result;

    let parsed: unknown;
    try {
        parsed = JSON.parse(first.text);
    } catch {
        return result;
    }

    const slimmed = Array.isArray(parsed)
        ? parsed.map((item) => (isRecord(item) ? slimGenericItem(item, undefined, ctx) : slimValue(item, undefined, ctx)))
        : (isRecord(parsed) ? slimObject(parsed, ctx) : parsed);

    if (ctx.category === 'search' && ctx.action === 'query_sql' && isRecord(parsed) && isRecord(slimmed)
        && Array.isArray(parsed.data) && Array.isArray(slimmed.data)) {
        if (ctx.sql && hasExplicitSqlProjection(ctx.sql)) {
            slimmed.data = parsed.data;
            return createTextResult(result, slimmed);
        }
        const rows = slimmed.data;
        const omittedColumns = [...new Set(parsed.data.flatMap((row, index) => {
            const returned = rows[index];
            return isRecord(row) && isRecord(returned)
                ? Object.keys(row).filter(column => !Object.prototype.hasOwnProperty.call(returned, column)) : [];
        }))];
        if (omittedColumns.length) slimmed.omittedColumns = omittedColumns;
    }

    return createTextResult(result, slimmed);
}
