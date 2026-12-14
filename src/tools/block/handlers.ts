import type { SiYuanClient } from '../../api/client';
import * as attributeApi from '../../api/block';
import * as blockApi from '../../api/block';
import * as transactionApi from '../../api/transaction';
import { readCurrentKnowledgeVerificationBody, validateBlockAttributeMutations } from '../../core/attribute-governance';
import type { PermissionManager } from '../../core/permissions';
import type { BlockAction } from '../../core/config';
import { normalizeKramdownResult, stripZeroWidthChars } from '../../core/normalize';
import {
    BlockAppendSchema,
    BlockBatchKramdownSchema,
    BlockBreadcrumbSchema,
    BlockDomSchema,
    BlockDocsInfoSchema,
    BlockGetAttrsSchema,
    BlockGetChildrenSchema,
    BlockGetKramdownSchema,
    BlockInfoSchema,
    BlockInsertSchema,
    BlockMoveSchema,
    BlockPatchTableSchema,
    BlockPrependSchema,
    BlockReplaceSchema,
    BlockSetAttrsSchema,
    BlockTransferReferencesSchema,
    BlockUpdateSchema,
} from '../../core/types';
import { isMissingBlockError } from '../internal/errorTranslation';
import { createSemanticError } from '../internal/validation';
import { createResultResolutionCache, ensurePermissionForDocumentId, resolveDocumentContextById, resolveResultItemContext } from '../internal/context';
import type { ToolActionHandler } from '../internal/define-tool';
import { filterItemsByPermission } from '../search';
import { createJsonResult, createPaginatedResult, createWriteSuccessResult, paginate, type ToolResult } from '../internal/shared';
import { applyUiRefresh } from '../internal/ui-refresh';
import { createFootnoteReferenceHint, createSiyuanBlockLinkHint, createUnresolvedBlockRefHint, extractKramdownContentForEditing, hasBlockRefIdFallbackAnchors, hasFootnoteReferences, hasSiyuanBlockLinks, normalizeDomInlineRefsAndTags, replaceEditTouchesIndexedInline, replaceRawKramdownBlock, replaceSingleKramdownBlockContentInDom } from '../internal/kramdown-safe';
import type { ReferenceMode } from '../internal/kramdown-safe';
import { normalizeMarkdownInputRefs, normalizeReplaceEditsRefs } from '../internal/markdown-input';
import { summarizeMarkdownDiff } from '../../core/write-diagnostics';
import { VERIFIED_BLOCK_REPLACE_TARGET, VERIFIED_WRITE_STATE_HASH } from '../../core/write-safety-hash';
import { loadTablePatch, planTablePatch, verifyTablePatch } from './table-patch';


type RecentUpdatedDocumentSummary = {
    documentId: string;
    notebook: string;
    path: string;
    hPath?: string;
    name?: string;
    updatedBlockCount: number;
    sampleBlocks: Array<{
        id?: string;
        type?: string;
        subtype?: string;
        content?: string;
        path?: string;
    }>;
};

type BlockActionHandler = ToolActionHandler;

async function getBlockType(client: SiYuanClient, id: string): Promise<string | undefined> {
    if (typeof (client as { request?: unknown }).request !== 'function') {
        return undefined;
    }

    try {
        const rows = await client.requestRead<unknown[]>('/api/query/sql', {
            stmt: `SELECT type FROM blocks WHERE id = '${String(id).replace(/\0/g, '').replace(/'/g, "''")}' LIMIT 1`,
        });
        const first = Array.isArray(rows) ? rows[0] : undefined;
        return first && typeof first === 'object' && typeof (first as Record<string, unknown>).type === 'string'
            ? (first as Record<string, string>).type
            : undefined;
    } catch {
        return undefined;
    }
}

function createDatabaseBlockHint(actionName: string): Record<string, unknown> {
    return {
        databaseBlock: true,
        warning: `${actionName} operated on a database/attribute-view block container. To read or edit database rows, columns, or cells, use av(action="get"|"render"|"add_rows"|"remove_rows"|"add_column"|"remove_column"|"set_cells") with the attribute view ID instead of editing the block as markdown.`,
        avToolHint: {
            read: 'av(action="get", id="<av-id>") or av(action="render", id="<av-id>", blockID="<database-block-id>")',
            write: 'av(action="set_cells"|"add_rows"|"remove_rows"|"add_column"|"remove_column", avID="<av-id>", ...)',
        },
    };
}

function withReferenceSemanticsHints<T extends Record<string, unknown>>(
    payload: T,
    data: string,
): T & Record<string, unknown> {
    return {
        ...payload,
        ...(hasSiyuanBlockLinks(data) ? createSiyuanBlockLinkHint() : {}),
        ...(hasFootnoteReferences(data) ? createFootnoteReferenceHint() : {}),
        ...(hasBlockRefIdFallbackAnchors(data) ? createUnresolvedBlockRefHint() : {}),
    };
}

function hasReferenceSemanticsHints(data: string): boolean {
    return hasSiyuanBlockLinks(data) || hasFootnoteReferences(data) || hasBlockRefIdFallbackAnchors(data);
}

function createReferenceSemanticsHints(data: string): Record<string, unknown> {
    return withReferenceSemanticsHints({}, data);
}

function isLowLevelRecentBlockType(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    return value !== 'd';
}

function createRecentUpdatedSampleBlock(item: unknown): {
    id?: string;
    type?: string;
    subtype?: string;
    content?: string;
    path?: string;
} {
    if (!item || typeof item !== 'object') return {};
    const typed = item as Record<string, unknown>;
    return {
        ...(typeof typed.id === 'string' ? { id: typed.id } : {}),
        ...(typeof typed.type === 'string' ? { type: typed.type } : {}),
        ...(typeof typed.subtype === 'string' ? { subtype: typed.subtype } : {}),
        ...(typeof typed.content === 'string' ? { content: typed.content } : {}),
        ...(typeof typed.path === 'string' ? { path: typed.path } : {}),
    };
}

async function aggregateRecentUpdatedDocuments(
    client: SiYuanClient,
    items: unknown[],
): Promise<{ documents: RecentUpdatedDocumentSummary[]; containsLowLevelBlocks: boolean }> {
    const cache = createResultResolutionCache();
    const grouped = new Map<string, RecentUpdatedDocumentSummary>();
    let containsLowLevelBlocks = false;

    for (const item of items) {
        if (item && typeof item === 'object') {
            const typedItem = item as Record<string, unknown>;
            if (isLowLevelRecentBlockType(typedItem.type)) {
                containsLowLevelBlocks = true;
            }
        }

        const context = await resolveResultItemContext(client, item, cache);
        if (!context?.documentId || !context.notebook || !context.path) continue;

        let group = grouped.get(context.documentId);
        if (!group) {
            let name: string | undefined;
            let hPath: string | undefined;
            try {
                const resolved = await resolveDocumentContextById(client, context.documentId);
                name = resolved.name;
                hPath = resolved.hPath;
            } catch {
                name = undefined;
                hPath = undefined;
            }

            group = {
                documentId: context.documentId,
                notebook: context.notebook,
                path: context.path,
                ...(hPath ? { hPath } : {}),
                ...(name ? { name } : {}),
                updatedBlockCount: 0,
                sampleBlocks: [],
            };
            grouped.set(context.documentId, group);
        }

        group.updatedBlockCount += 1;
        if (group.sampleBlocks.length < 3) {
            group.sampleBlocks.push(createRecentUpdatedSampleBlock(item));
        }
    }

    return {
        documents: [...grouped.values()],
        containsLowLevelBlocks,
    };
}

function createSlimWriteResult(
    rawResult: unknown,
    context: {
        action: 'insert' | 'prepend' | 'append';
        dataType: string;
        parentID?: string;
        previousID?: string;
        nextID?: string;
    } & Record<string, unknown>,
): ToolResult {
    const operationBatch = Array.isArray(rawResult) ? rawResult[0] : rawResult;
    const firstOperation = operationBatch && typeof operationBatch === 'object' && Array.isArray((operationBatch as { doOperations?: unknown[] }).doOperations)
        ? (operationBatch as { doOperations: Array<Record<string, unknown>> }).doOperations[0]
        : undefined;

    const id = typeof firstOperation?.id === 'string' ? firstOperation.id : undefined;
    const parentID = typeof firstOperation?.parentID === 'string' ? firstOperation.parentID : context.parentID;
    const previousID = typeof firstOperation?.previousID === 'string' ? firstOperation.previousID : context.previousID;
    const nextID = typeof firstOperation?.nextID === 'string' ? firstOperation.nextID : context.nextID;

    const payload: Record<string, unknown> = {
        action: context.action,
        ...(id ? { id } : {}),
        ...(parentID ? { parentID } : {}),
        ...(previousID ? { previousID } : {}),
        ...(nextID ? { nextID } : {}),
        dataType: context.dataType,
    };
    for (const [key, value] of Object.entries(context)) {
        if (!['action', 'dataType', 'parentID', 'previousID', 'nextID'].includes(key)) {
            payload[key] = value;
        }
    }

    return createWriteSuccessResult(payload);
}

function createUpdateResult(
    rawResult: unknown,
    context: {
        id: string;
        dataType: 'markdown' | 'dom';
        data: string;
    } & Record<string, unknown>,
): ToolResult {
    const payload: Record<string, unknown> = {
        success: true,
        id: context.id,
        dataType: context.dataType,
    };
    for (const [key, value] of Object.entries(context)) {
        if (!['id', 'dataType', 'data'].includes(key)) {
            payload[key] = value;
        }
    }

    if (context.dataType === 'markdown') {
        payload.markdown = stripZeroWidthChars(context.data);
    }

    Object.assign(payload, createReferenceSemanticsHints(context.data));

    if (rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)) {
        const updated = (rawResult as Record<string, unknown>).updated;
        if (updated !== undefined) {
            payload.updated = updated;
        }
    }

    if (context.dataType === 'markdown' && /[\r\n]/.test(context.data) && context.blockType !== 't' && context.blockType !== 'p') {
        payload.warning = 'block(update) is best for single-block replacement. Multi-line markdown may be truncated to the first line by SiYuan; use block(append), block(prepend), or block(insert) when you need multiple blocks or tables.';
    }

    return createJsonResult(payload);
}

function createBatchInsertAnchorValidationResult(itemIndex: number): ToolResult {
    return {
        content: [{
            type: 'text',
            text: JSON.stringify({
                error: {
                    type: 'validation_error',
                    tool: 'block',
                    action: 'insert',
                    message: 'Invalid arguments for block(action="insert").',
                    fields: [{
                        path: `blocks[${itemIndex}].previousID`,
                        message: 'Provide nextID, previousID, or parentID for each block, or set a batch-level parentID/previousID/nextID.',
                    }],
                },
            }, null, 2),
        }],
        isError: true,
    };
}

async function normalizeBatchInsertBlocks(
    client: SiYuanClient,
    permMgr: PermissionManager,
    blocks: Array<{
        dataType: 'markdown' | 'dom';
        data: string;
        nextID?: string;
        previousID?: string;
        parentID?: string;
    }>,
    defaults: {
        referenceMode?: ReferenceMode;
        nextID?: string;
        previousID?: string;
        parentID?: string;
    },
): Promise<Array<{
    dataType: 'markdown' | 'dom';
    data: string;
    nextID?: string;
    previousID?: string;
    parentID?: string;
}>> {
    return Promise.all(blocks.map(async (block) => ({
        ...block,
        data: await normalizeWriteData(client, permMgr, block.dataType, block.data, 'block.insert', defaults.referenceMode),
        nextID: block.nextID ?? defaults.nextID,
        previousID: block.previousID ?? defaults.previousID,
        parentID: block.parentID ?? defaults.parentID,
    })));
}

async function normalizeWriteData(client: SiYuanClient, permMgr: PermissionManager, dataType: 'markdown' | 'dom', data: string, actionName: string, referenceMode?: ReferenceMode): Promise<string> {
    if (dataType === 'dom') {
        if (referenceMode && referenceMode !== 'preserve') throw createSemanticError('invalid_arguments', '显式切换引用类型仅适用于 Markdown。');
        return normalizeDomInlineRefsAndTags(data, actionName);
    }

    return normalizeMarkdownInputRefs(client, permMgr, data, actionName, { referenceMode });
}

const NON_RESTORABLE_UPDATE_ATTRS = new Set(['id', 'updated']);

function selectRestorableUpdateAttrs(value: unknown): Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([name, attrValue]) => (
        !NON_RESTORABLE_UPDATE_ATTRS.has(name.toLowerCase())
        && typeof attrValue === 'string'
        && attrValue.length > 0
    ))) as Record<string, string>;
}

async function updateBlockPreservingAttrs(
    client: SiYuanClient,
    block: { id: string; dataType: 'markdown' | 'dom'; data: string; editKind?: 'editorial' | 'substantive'; verificationMarkdown?: string },
): Promise<{ result: unknown; preservedAttributeCount: number }> {
    const attrs = selectRestorableUpdateAttrs(await blockApi.getBlockAttrs(client, block.id));
    const stale = await needsVerificationRefresh(client, block, attrs);
    if (stale) {
        // 先标陈，避免正文已落盘而属性恢复失败时仍呈现旧核验。
        attrs['custom-verification-stale'] = 'true';
        await blockApi.setBlockAttrs(client, block.id, { 'custom-verification-stale': 'true' });
    }
    const result = await blockApi.updateBlock(client, block.dataType, block.data, block.id);
    if (Object.keys(attrs).length > 0) {
        await blockApi.setBlockAttrs(client, block.id, attrs);
    }
    return { result, preservedAttributeCount: Object.keys(attrs).length };
}

function editorialText(markdown: string): string {
    // 只放行句末全角标点。中间标点可能分隔数字或改变命题范围。
    return markdown.replace(/[。！]+$/u, '');
}

async function needsVerificationRefresh(client: SiYuanClient,
    block: { id: string; dataType: 'markdown' | 'dom'; data: string; editKind?: 'editorial' | 'substantive'; verificationMarkdown?: string },
    attrs: Record<string, string>): Promise<boolean> {
    if (!['evidence-verified', 'execution-verified'].includes(attrs['custom-verification-status'])
        || attrs['custom-verification-stale'] === 'true') return false;
    if (block.dataType === 'dom' && block.verificationMarkdown === undefined) {
        return (await blockApi.getBlockDOM(client, block.id)).dom !== block.data;
    }
    const before = extractKramdownContentForEditing((await blockApi.getBlockKramdown(client, block.id)).kramdown).trim();
    const after = extractKramdownContentForEditing(block.verificationMarkdown ?? block.data).trim();
    return before !== after && (block.editKind !== 'editorial' || editorialText(before) !== editorialText(after));
}

async function batchUpdateBlocksPreservingAttrs(
    client: SiYuanClient,
    blocks: Array<{ id: string; dataType: 'markdown' | 'dom'; data: string }>,
    editKind?: 'editorial' | 'substantive',
): Promise<{ result: unknown; preservedAttributeCount: number }> {
    const attrsById = await blockApi.batchGetBlockAttrs(client, blocks.map((block) => block.id));
    const stale: Array<{ id: string; attrs: Record<string, string> }> = [];
    for (const block of blocks) {
        const attrs = attrsById?.[block.id];
        if (attrs && await needsVerificationRefresh(client, { ...block, editKind }, attrs)) {
            attrs['custom-verification-stale'] = 'true';
            stale.push({ id: block.id, attrs: { 'custom-verification-stale': 'true' } });
        }
    }
    const restorations = blocks.flatMap((block) => {
        const attrs = selectRestorableUpdateAttrs(attrsById?.[block.id]);
        return Object.keys(attrs).length > 0 ? [{ id: block.id, attrs }] : [];
    });
    if (stale.length) await blockApi.batchSetBlockAttrs(client, stale);
    const result = await blockApi.batchUpdateBlock(client, blocks);
    await blockApi.batchSetBlockAttrs(client, restorations);
    return {
        result,
        preservedAttributeCount: restorations.reduce((sum, item) => sum + Object.keys(item.attrs).length, 0),
    };
}

function extractBatchInsertCreatedBlockIds(rawResult: unknown): string[] {
    const batches = Array.isArray(rawResult) ? rawResult : [rawResult];
    const ids: string[] = [];

    for (const batch of batches) {
        if (!batch || typeof batch !== 'object') continue;
        const doOperations = (batch as { doOperations?: unknown }).doOperations;
        if (!Array.isArray(doOperations)) continue;

        for (const operation of doOperations) {
            if (!operation || typeof operation !== 'object') continue;
            const id = (operation as { id?: unknown }).id;
            if (typeof id === 'string' && id.length > 0 && !ids.includes(id)) {
                ids.push(id);
            }
        }
    }

    return ids;
}

function createBatchInsertVerificationErrorResult(
    blockCount: number,
    transactions: unknown,
): ToolResult {
    return {
        content: [{
            type: 'text',
            text: JSON.stringify({
                error: {
                    type: 'api_error',
                    tool: 'block',
                    action: 'insert',
                    reason: 'empty_transaction_result',
                    message: `SiYuan accepted insert for ${blockCount} block(s), but returned no created block IDs.`,
                    hint: 'Check that each item includes nextID, previousID, or parentID, or provide one batch-level parentID/previousID/nextID, then retry. MCP now rejects no-op insert responses instead of reporting success.',
                    transactions,
                },
            }, null, 2),
        }],
        isError: true,
    };
}

const handleInsert: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockInsertSchema.parse(rawArgs);
    if (parsed.blocks) {
        const normalizedBlocks = await normalizeBatchInsertBlocks(client, permMgr, parsed.blocks, {
            referenceMode: parsed.referenceMode,
            parentID: parsed.parentID,
            previousID: parsed.previousID,
            nextID: parsed.nextID,
        });
        const reloadIds = new Set<string>();
        for (const [index, block] of normalizedBlocks.entries()) {
            const refId = block.nextID || block.previousID || block.parentID;
            if (!refId) return createBatchInsertAnchorValidationResult(index);
            const { denied, context } = await ensurePermissionForDocumentId(client, permMgr, refId, 'write');
            if (denied) return denied;
            reloadIds.add(context.documentId);
        }
        const result = await blockApi.batchInsertBlock(client, normalizedBlocks);
        const createdBlockIds = extractBatchInsertCreatedBlockIds(result);
        if (createdBlockIds.length === 0) {
            return createBatchInsertVerificationErrorResult(normalizedBlocks.length, result);
        }
        return applyUiRefresh(client, createJsonResult({
            success: true,
            action: 'insert',
            count: normalizedBlocks.length,
            createdBlockIDs: createdBlockIds,
            transactions: result,
            ...(normalizedBlocks.some((block) => hasReferenceSemanticsHints(block.data)) ? createReferenceSemanticsHints(normalizedBlocks.map((block) => block.data).join('\n')) : {}),
        }), [...reloadIds].map((id) => ({ type: 'reloadProtyle' as const, id })));
    }
    const refId = parsed.nextID || parsed.previousID || parsed.parentID;
    let targetDocumentId: string | undefined;
    if (refId) {
        const { denied, context } = await ensurePermissionForDocumentId(client, permMgr, refId, 'write');
        if (denied) return denied;
        targetDocumentId = context.documentId;
    }
    const data = await normalizeWriteData(client, permMgr, parsed.dataType!, parsed.data!, 'block.insert', parsed.referenceMode);
    const result = await blockApi.insertBlock(client, parsed.dataType!, data, parsed.nextID, parsed.previousID, parsed.parentID);
    return applyUiRefresh(client, createSlimWriteResult(result, withReferenceSemanticsHints({
        action: 'insert',
        dataType: parsed.dataType!,
        parentID: parsed.parentID,
        previousID: parsed.previousID,
        nextID: parsed.nextID,
    }, data)), targetDocumentId ? [{ type: 'reloadProtyle', id: targetDocumentId }] : []);
};

const handlePrepend: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockPrependSchema.parse(rawArgs);
    const { denied, context } = await ensurePermissionForDocumentId(client, permMgr, parsed.parentID, 'write');
    if (denied) return denied;
    const data = await normalizeWriteData(client, permMgr, parsed.dataType, parsed.data, 'block.prepend', parsed.referenceMode);
    const result = await blockApi.prependBlock(client, parsed.dataType, data, parsed.parentID);
    return applyUiRefresh(client, createSlimWriteResult(result, withReferenceSemanticsHints({
        action: 'prepend',
        dataType: parsed.dataType,
        parentID: parsed.parentID,
    }, data)), [{ type: 'reloadProtyle', id: context.documentId }]);
};

export async function prepareBlockAppend(client: SiYuanClient, permMgr: PermissionManager, rawArgs: Record<string, unknown>) {
    const parsed = BlockAppendSchema.parse(rawArgs);
    const { denied, context } = await ensurePermissionForDocumentId(client, permMgr, parsed.parentID, 'write');
    if (denied) return { parsed, context, rejected: denied };
    if (parsed.parentID !== context.documentId) {
        const current = await blockApi.getBlockDOM(client, parsed.parentID);
        if (/^\s*<[^>]+\sdata-type=["']NodeHeading["']/.test(current?.dom ?? '')) {
            return { parsed, context, rejected: { ...createJsonResult({ error: {
                type: 'validation_error', code: 'append_parent_is_heading', blockId: parsed.parentID,
                message: '标题块没有子块。请用 block.insert 的 previousID 指定这个标题或该节最后一个块，以插入同级块。',
            } }), isError: true } };
        }
    }
    return { parsed, context };
}

const handleAppend: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const { parsed, context, rejected } = await prepareBlockAppend(client, permMgr, rawArgs);
    if (rejected) return rejected;
    const data = await normalizeWriteData(client, permMgr, parsed.dataType, parsed.data, 'block.append', parsed.referenceMode);
    const result = await blockApi.appendBlock(client, parsed.dataType, data, parsed.parentID);
    if (extractBatchInsertCreatedBlockIds(result).length === 0) {
        return { ...createJsonResult({ error: {
            type: 'outcome_unknown', code: 'empty_transaction_result',
            message: '思源未回传任何新块 ID。请核对父块下的实际内容，确认结果后再决定是否重试。',
        } }), isError: true };
    }
    return applyUiRefresh(client, createSlimWriteResult(result, withReferenceSemanticsHints({
        action: 'append',
        dataType: parsed.dataType,
        parentID: parsed.parentID,
    }, data)), [{ type: 'reloadProtyle', id: context.documentId }]);
};

/** 只从写后回读的项目角色触发导图，不扫描普通笔记。 */
async function syncMindmapsForBlocks(client: SiYuanClient, permMgr: PermissionManager, ids: string[]) {
    const projects: string[] = [];
    for (const id of ids) {
        const attrs = await attributeApi.getBlockAttrs(client, id) || {};
        if (['project-profile', 'stage-ledger', 'artifact-index', 'project-state', 'workstream-state', 'event'].includes(attrs['custom-progress-role'])
            && attrs['custom-progress-project-id']) projects.push(attrs['custom-progress-project-id']);
    }
    if (!projects.length) return [];
    const { syncEnabledProjectMindmaps } = await import('../project');
    return syncEnabledProjectMindmaps(client, permMgr, projects);
}

async function checkUpdateMarkdown(client: SiYuanClient, blockType: string | undefined, dataType: string, markdown: string, force = false) {
    if (dataType !== 'markdown' || (!force && !/[\r\n]/.test(markdown.trim()))) return;
    if (!blockType) throw createSemanticError('state_changed', '暂时无法核对目标块类型，未执行多行更新。');
    if (blockType !== 'p' && blockType !== 't' && !(force && blockType === 'h')) return;
    const { html } = await client.requestRead<{ html?: string }>('/api/lute/md2html', { markdown, mode: '' });
    const single = blockType === 'p' ? /^<p(?:\s[^>]*)?>[\s\S]*?<\/p>$/u
        : blockType === 'h' ? /^<h([1-6])(?:\s[^>]*)?>[\s\S]*?<\/h\1>$/u
        : /^<table(?:\s[^>]*)?>[\s\S]*?<\/table>$/u;
    const closing = blockType === 'p' ? /<\/p>/giu : blockType === 'h' ? /<\/h[1-6]>/giu : /<\/table>/giu;
    if (typeof html !== 'string' || !single.test(html.trim()) || [...html.matchAll(closing)].length !== 1) {
        throw createSemanticError('invalid_arguments',
            '更新内容必须解析为一个与目标同类型的段落、标题或普通表格。新增多个块请用 block.insert。',
            'block_update_multiple_blocks');
    }
}

async function prepareBatchUpdate(client: SiYuanClient, permMgr: PermissionManager, parsed: ReturnType<typeof BlockUpdateSchema.parse>) {
    const reloadIds = new Set<string>();
    const databaseBlockIds: string[] = [];
    const items = [];
    for (const { id, dataType, data, expectedType } of parsed.items!) {
        const { denied, context } = await ensurePermissionForDocumentId(client, permMgr, id, 'write');
        if (denied) throw createSemanticError('permission_denied', '无权更新指定块。');
        const blockType = await getBlockType(client, id);
        if (expectedType && blockType !== expectedType) {
            throw createSemanticError('state_changed', '目标块 ' + id + ' 类型与声明不符，整批未执行。', 'block_type_mismatch');
        }
        if (expectedType && (dataType !== 'markdown' || /(?:^|\n)\s*\{:/u.test(data))) {
            throw createSemanticError('invalid_arguments', '稳定块仅接受不含块属性的 Markdown。');
        }
        const markdown = await normalizeWriteData(client, permMgr, dataType, data, 'block.update', parsed.referenceMode);
        await checkUpdateMarkdown(client, blockType, dataType, markdown, Boolean(expectedType));
        if (blockType === 'av') databaseBlockIds.push(id);
        reloadIds.add(context.documentId);
        items.push({ id, dataType, data: markdown });
    }
    return { items, reloadIds, databaseBlockIds };
}

export async function checkBlockUpdatePreflight(client: SiYuanClient, permissions: PermissionManager, args: Record<string, unknown>) {
    const parsed = BlockUpdateSchema.parse(args);
    if (parsed.items) {
        await prepareBatchUpdate(client, permissions, parsed);
        return;
    }
    if (parsed.dataType !== 'markdown' || !/[\r\n]/.test(parsed.data!.trim())) return;
    if ((await ensurePermissionForDocumentId(client, permissions, parsed.id!, 'write')).denied) {
        throw createSemanticError('permission_denied', '无权预检该块的更新。');
    }
    await checkUpdateMarkdown(client, await getBlockType(client, parsed.id!), parsed.dataType, parsed.data!);
}

const handleUpdate: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockUpdateSchema.parse(rawArgs);
    if (parsed.items) {
        const { items, reloadIds, databaseBlockIds } = await prepareBatchUpdate(client, permMgr, parsed);
        const { result, preservedAttributeCount } = await batchUpdateBlocksPreservingAttrs(client, items, parsed.editKind);
        const mindmapSync = await syncMindmapsForBlocks(client, permMgr, items.map((item) => item.id));
        return applyUiRefresh(client, createJsonResult({
            success: true,
            action: 'update',
            count: parsed.items.length,
            ...(mindmapSync.length ? { mindmapSync } : {}),
            transactions: result,
            attributesPreserved: true,
            preservedAttributeCount,
            ...(items.some((item) => hasReferenceSemanticsHints(item.data)) ? createReferenceSemanticsHints(items.map((item) => item.data).join('\n')) : {}),
            ...(databaseBlockIds.length > 0 ? {
                databaseBlockIds,
                ...createDatabaseBlockHint('block.update'),
            } : {}),
        }), [...reloadIds].map((id) => ({ type: 'reloadProtyle' as const, id })));
    }
    const { denied, context } = await ensurePermissionForDocumentId(client, permMgr, parsed.id!, 'write');
    if (denied) return denied;
    const blockType = await getBlockType(client, parsed.id!);
    const data = await normalizeWriteData(client, permMgr, parsed.dataType!, parsed.data!, 'block.update', parsed.referenceMode);
    await checkUpdateMarkdown(client, blockType, parsed.dataType!, data);
    const { result, preservedAttributeCount } = await updateBlockPreservingAttrs(client, {
        id: parsed.id!,
        dataType: parsed.dataType!,
        data,
        editKind: parsed.editKind,
    });
    const mindmapSync = await syncMindmapsForBlocks(client, permMgr, [parsed.id!]);
    return applyUiRefresh(client, createUpdateResult(result, {
        id: parsed.id!,
        dataType: parsed.dataType!,
        data,
        attributesPreserved: true,
        preservedAttributeCount,
        ...(mindmapSync.length ? { mindmapSync } : {}),
        ...(blockType ? { blockType } : {}),
        ...(blockType === 'av' ? createDatabaseBlockHint('block.update') : {}),
    }), [{ type: 'reloadProtyle', id: context.documentId }]);
};

async function findReplaceParagraph(client: SiYuanClient, parentId: string, original: string): Promise<string> {
    const pending = [parentId];
    const matches: string[] = [];
    let count = 0;
    while (pending.length && matches.length < 2) {
        const children = await blockApi.getChildBlocks(client, pending.pop()!);
        count += children.length;
        if (count > 500) throw createSemanticError('invalid_arguments', '列表过长。请指定要改的段落 ID。');
        for (const block of children) {
            if (block.type === 'l' || block.type === 'i') pending.push(block.id);
            if (block.type === 'p' && typeof block.markdown === 'string' && block.markdown.includes(original)) matches.push(block.id);
        }
    }
    if (matches.length !== 1) throw createSemanticError('invalid_arguments', '列表中须有且只有一个段落匹配。请提供更精确的原文或段落 ID。', 'list_replace_target_ambiguous');
    return matches[0];
}

async function planBlockReplace(client: SiYuanClient, permMgr: PermissionManager, parsed: ReturnType<typeof BlockReplaceSchema.parse>) {
    const editsInput = Array.isArray(parsed.edit) ? parsed.edit : [parsed.edit];
    if (parsed.mode === 'kramdown_raw') {
        const { dom } = await blockApi.getBlockDOM(client, parsed.id);
        const nodeType = /^\s*<[^>]+\sdata-type=["'](NodeParagraph|NodeTable)["']/u.exec(dom)?.[1];
        const type = nodeType === 'NodeParagraph' ? 'p' : nodeType === 'NodeTable' ? 't' : undefined;
        if (type !== 'p' && type !== 't') throw createSemanticError('invalid_arguments', '原始替换仅支持指定的段落或表格块。列表请指定段落 ID。');
        const { kramdown: originalContent } = normalizeKramdownResult(await blockApi.getBlockKramdown(client, parsed.id));
        const edits = await normalizeReplaceEditsRefs(client, permMgr, editsInput, 'block.replace', parsed.referenceMode);
        const result = replaceRawKramdownBlock(originalContent, edits);
        const markdown = await normalizeMarkdownInputRefs(client, permMgr, result.markdown, 'block.replace');
        await checkUpdateMarkdown(client, type, 'markdown', markdown, true);
        return { targetId: parsed.id, originalContent, edits: editsInput, ...result, markdown,
            kramdown: markdown + result.kramdown.slice(result.markdown.length) };
    }
    const edits = await normalizeReplaceEditsRefs(client, permMgr, editsInput, 'block.replace', parsed.referenceMode);
    const requestedDom = await blockApi.getBlockDOM(client, parsed.id);
    const isList = /^\s*<[^>]+\sdata-type=["'](?:NodeList|NodeListItem)["']/u.test(requestedDom?.dom ?? '');
    const targetId = isList ? await findReplaceParagraph(client, parsed.id, edits[0].old) : parsed.id;
    if (targetId !== parsed.id && (await ensurePermissionForDocumentId(client, permMgr, targetId, 'write')).denied) {
        throw createSemanticError('permission_denied', '无权编辑匹配的列表段落。');
    }
    const current = normalizeKramdownResult(await blockApi.getBlockKramdown(client, targetId));
    const originalContent = typeof current.kramdown === 'string' ? current.kramdown : '';
    const dom = isList ? await blockApi.getBlockDOM(client, targetId) : requestedDom;
    const originalDom = typeof dom.dom === 'string' ? dom.dom : '';
    return { targetId, originalContent, edits, ...replaceSingleKramdownBlockContentInDom(originalContent, originalDom, edits, 'block.replace') };
}

export async function previewBlockReplace(client: Parameters<BlockActionHandler>[0]['client'], permMgr: PermissionManager, args: Record<string, unknown>) {
    const { originalContent, kramdown, targetId } = await planBlockReplace(client, permMgr, BlockReplaceSchema.parse(args));
    return { ...summarizeMarkdownDiff(originalContent, kramdown), targetId };
}

const handleReplace: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockReplaceSchema.parse(rawArgs);
    const { denied, context } = await ensurePermissionForDocumentId(client, permMgr, parsed.id, 'write');
    if (denied) return denied;
    const { targetId, originalContent, edits, kramdown: nextContent, markdown: nextMarkdown, dom: nextDom, summary } = await planBlockReplace(client, permMgr, parsed);
    const expectedTarget = (rawArgs as { [VERIFIED_BLOCK_REPLACE_TARGET]?: string })[VERIFIED_BLOCK_REPLACE_TARGET];
    if (expectedTarget && targetId !== expectedTarget) {
        throw createSemanticError('state_changed', '列表段落定位与预检不一致，未执行替换。');
    }
    const changed = nextContent !== originalContent;

    if (changed) {
        const shouldReparseIndexedInline = parsed.mode === 'kramdown_raw' || edits.some(replaceEditTouchesIndexedInline);
        await updateBlockPreservingAttrs(client, {
            id: targetId,
            dataType: shouldReparseIndexedInline ? 'markdown' : 'dom',
            data: shouldReparseIndexedInline ? nextMarkdown : nextDom,
            editKind: parsed.editKind,
            verificationMarkdown: nextMarkdown,
        });
    }

    const mindmapSync = changed ? await syncMindmapsForBlocks(client, permMgr, [targetId]) : [];
    return applyUiRefresh(client, createJsonResult({
        success: true,
        ...(mindmapSync.length ? { mindmapSync } : {}),
        action: 'replace',
        id: parsed.id,
        ...(targetId === parsed.id ? {} : { targetId }),
        changed,
        attributesPreserved: true,
        editsApplied: summary.length,
        replacements: summary,
        ...(hasReferenceSemanticsHints(nextContent) ? createReferenceSemanticsHints(nextContent) : {}),
    }), changed ? [{ type: 'reloadProtyle', id: context.documentId }] : []);
};

export async function readBlockPatchTableState(client: SiYuanClient, permMgr: PermissionManager, args: Record<string, unknown>) {
    const loaded = await loadTablePatch(client, permMgr, BlockPatchTableSchema.parse(args));
    const preview = args.validateOnly === true ? (await planTablePatch(client, permMgr, loaded)).summary : undefined;
    return { hash: loaded.hash, targetIds: [loaded.input.id], summary: { targetCount: 1, ...(preview ? { tablePatch: preview } : {}) } };
}

const handlePatchTable: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockPatchTableSchema.parse(rawArgs);
    const loaded = await loadTablePatch(client, permMgr, parsed);
    const plan = await planTablePatch(client, permMgr, loaded);
    const expectedHash = (rawArgs as { [VERIFIED_WRITE_STATE_HASH]?: string })[VERIFIED_WRITE_STATE_HASH];
    if (expectedHash && (loaded.hash !== expectedHash || (await loadTablePatch(client, permMgr, parsed)).hash !== expectedHash)) {
        throw createSemanticError('state_changed', '表格在预检后发生变化，请重新规划补丁。');
    }
    const changed = loaded.dom !== plan.patched;
    let canonicalizedDiff: ReturnType<typeof verifyTablePatch>;
    if (changed) {
        await updateBlockPreservingAttrs(client, { id: parsed.id, dataType: 'dom', data: plan.patched });
        const { dom } = await blockApi.getBlockDOM(client, parsed.id);
        canonicalizedDiff = verifyTablePatch(dom, parsed.id, plan);
        if (canonicalizedDiff === undefined) {
            return { ...createJsonResult({
                error: { type: 'readback_mismatch', code: 'table_patch_readback_mismatch', message: '内核已接受表格补丁，但回读未通过，请先核对表格，不要重试。' },
                id: parsed.id,
            }), isError: true };
        }
    }
    return applyUiRefresh(client, createJsonResult({
        success: true,
        action: 'patch_table',
        id: parsed.id,
        changed,
        ...plan.summary,
        ...(canonicalizedDiff?.length && { canonicalizedDiff }),
        verified: true,
    }), changed ? [{ type: 'reloadProtyle', id: loaded.context.documentId }] : []);
};

const handleMove: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockMoveSchema.parse(rawArgs);
    const sourceIds = parsed.ids ?? [parsed.id!];
    const sourceDocumentIds = new Set<string>();
    for (const id of sourceIds) {
        const source = await ensurePermissionForDocumentId(client, permMgr, id, 'write');
        if (source.denied) return source.denied;
        sourceDocumentIds.add(source.context.documentId);
    }
    if (parsed.parentID) {
        const destination = await ensurePermissionForDocumentId(client, permMgr, parsed.parentID, 'write');
        if (destination.denied) return destination.denied;
    }
    if (parsed.previousID) {
        const sibling = await ensurePermissionForDocumentId(client, permMgr, parsed.previousID, 'write');
        if (sibling.denied) return sibling.denied;
    }
    const movedResults = [];
    const apiCallOrder = [...sourceIds].reverse();
    for (const id of apiCallOrder) {
        movedResults.push(await blockApi.moveBlock(client, id, parsed.previousID, parsed.parentID));
    }
    const result = parsed.ids ? movedResults : movedResults[0];
    const operations = [...sourceDocumentIds].map((id) => ({ type: 'reloadProtyle' as const, id }));
    if (parsed.parentID) {
        const destination = await ensurePermissionForDocumentId(client, permMgr, parsed.parentID, 'write');
        if (destination.denied) return destination.denied;
        operations.push({ type: 'reloadProtyle', id: destination.context.documentId });
    }
    if (parsed.previousID) {
        const sibling = await ensurePermissionForDocumentId(client, permMgr, parsed.previousID, 'write');
        if (sibling.denied) return sibling.denied;
        operations.push({ type: 'reloadProtyle', id: sibling.context.documentId });
    }
    return applyUiRefresh(client, createWriteSuccessResult({
        ...(parsed.ids ? {
            ids: parsed.ids,
            finalOrder: parsed.ids,
            apiCallOrder,
            count: parsed.ids.length,
        } : { id: parsed.id }),
        ...(parsed.previousID ? { previousID: parsed.previousID } : {}),
        ...(parsed.parentID ? { parentID: parsed.parentID } : {}),
    }, result), operations);
};

const handleGetKramdown: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockGetKramdownSchema.parse(rawArgs);
    const { denied } = await ensurePermissionForDocumentId(client, permMgr, parsed.id, 'read');
    if (denied) return denied;
    const result = normalizeKramdownResult(await blockApi.getBlockKramdown(client, parsed.id));
    return createJsonResult(result);
};

const handleBatchKramdown: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockBatchKramdownSchema.parse(rawArgs);
    const mode = parsed.mode ?? 'md';
    await permMgr.reload();

    const resolutions: Array<{
        id: string;
        readable: boolean;
        error?: Record<string, unknown>;
    }> = [];

    for (const id of parsed.ids) {
        try {
            const context = await resolveDocumentContextById(client, id);
            if (!permMgr.canRead(context.notebook)) {
                const currentPermission = permMgr.get(context.notebook);
                resolutions.push({
                    id,
                    readable: false,
                    error: {
                        type: 'permission_denied',
                        message: `Notebook "${context.notebook}" has permission "${currentPermission}", read access is required.`,
                        notebook: context.notebook,
                        currentPermission,
                        requiredPermission: 'read',
                    },
                });
                continue;
            }
            resolutions.push({ id, readable: true });
        } catch (error) {
            resolutions.push({
                id,
                readable: false,
                error: isMissingBlockError(error)
                    ? {
                        type: 'not_found',
                        message: `Block not found: ${id}`,
                    }
                    : {
                        type: 'resolution_error',
                        message: error instanceof Error ? error.message : String(error),
                    },
            });
        }
    }

    const readableIds = Array.from(new Set(
        resolutions.filter((item) => item.readable).map((item) => item.id),
    ));
    let kramdowns: Record<string, string> = {};
    let requestError: Record<string, unknown> | undefined;
    if (readableIds.length > 0) {
        try {
            kramdowns = await blockApi.getBlockKramdowns(client, readableIds, mode);
        } catch (error) {
            requestError = {
                type: 'api_error',
                message: error instanceof Error ? error.message : String(error),
            };
        }
    }

    const items = resolutions.map((resolution) => {
        if (!resolution.readable) {
            return { id: resolution.id, ok: false, error: resolution.error };
        }
        if (requestError) {
            return { id: resolution.id, ok: false, error: requestError };
        }
        if (!Object.prototype.hasOwnProperty.call(kramdowns, resolution.id)) {
            return {
                id: resolution.id,
                ok: false,
                error: {
                    type: 'not_found',
                    message: `Block not found: ${resolution.id}`,
                },
            };
        }
        return {
            id: resolution.id,
            ok: true,
            kramdown: stripZeroWidthChars(kramdowns[resolution.id]),
        };
    });
    const succeeded = items.filter((item) => item.ok).length;
    const failed = items.length - succeeded;

    return createJsonResult({
        items,
        requested: items.length,
        succeeded,
        failed,
        partial: failed > 0 && succeeded > 0,
    });
};

const handleGetChildren: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockGetChildrenSchema.parse(rawArgs);
    const { denied } = await ensurePermissionForDocumentId(client, permMgr, parsed.id, 'read');
    if (denied) return denied;
    const result = await blockApi.getChildBlocks(client, parsed.id);
    const children = Array.isArray(result) ? result : [];
    const paged = paginate(children, parsed.page ?? 1, parsed.pageSize ?? 50);
    return createPaginatedResult(paged.items, paged, {
        ...(paged.truncated ? {
            hint: 'Use page/pageSize to paginate. For focused reads, use block(action="get_kramdown") or search(action="query_sql") with a parent_id filter.',
        } : {}),
    });
};

const handleTransferReferences: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockTransferReferencesSchema.parse(rawArgs);
    const source = await ensurePermissionForDocumentId(client, permMgr, parsed.fromID, 'write');
    if (source.denied) return source.denied;
    const target = await ensurePermissionForDocumentId(client, permMgr, parsed.toID, 'write');
    if (target.denied) return target.denied;
    await blockApi.transferBlockRef(client, parsed.fromID, parsed.toID, parsed.refIDs);
    return applyUiRefresh(client, createJsonResult({ success: true, fromID: parsed.fromID, toID: parsed.toID }), [
        { type: 'reloadProtyle', id: source.context.documentId },
        { type: 'reloadProtyle', id: target.context.documentId },
    ]);
};

const handleSetAttrs: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockSetAttrsSchema.parse(rawArgs);
    const inputItems = parsed.items ?? [{ id: parsed.id!, attrs: parsed.attrs!, verification: parsed.verification }];
    const contexts = [];
    for (const item of inputItems) {
        const { denied, context } = await ensurePermissionForDocumentId(client, permMgr, item.id, 'write');
        if (denied) return denied;
        contexts.push(context);
    }
    const { completedProjects: mindmapProjects, items } = await validateBlockAttributeMutations(client, permMgr, inputItems);
    const verifiedItems = items.filter(item => item.verifiedBody !== undefined);
    if (verifiedItems.length) {
        const latest = await Promise.all(verifiedItems.map(item => readCurrentKnowledgeVerificationBody(client, item.id)));
        if (verifiedItems.some((item, index) => latest[index] !== item.verifiedBody)) {
            throw createSemanticError('state_changed', '原子正文在本次重验期间变化，请重新预检。');
        }
    }
    await transactionApi.performTransactions(client, [{
        doOperations: items.map((item) => ({
            action: 'setAttrs',
            id: item.id,
            data: JSON.stringify(item.attrs),
        })),
        undoOperations: [],
    }]);
    const readbacks = [];
    for (const item of items) {
        const readback = await attributeApi.getBlockAttrs(client, item.id);
        for (const [name, value] of Object.entries(item.attrs)) {
            if ((readback[name] ?? '') !== value) throw new Error(`块 ${item.id} 的属性 ${name} 写入后回读不一致。`);
        }
        readbacks.push({ id: item.id, attrs: item.attrs });
        if (['project-profile', 'stage-ledger', 'artifact-index', 'project-state', 'workstream-state', 'event'].includes(readback['custom-progress-role'])
            && readback['custom-progress-project-id']) mindmapProjects.push(readback['custom-progress-project-id']);
    }
    const { syncEnabledProjectMindmaps } = await import('../project');
    const mindmapSync = await syncEnabledProjectMindmaps(client, permMgr, mindmapProjects);
    const refreshes = [...new Set(contexts.map((context) => context.documentId))]
        .map((id) => ({ type: 'reloadProtyle' as const, id }));
    return applyUiRefresh(client, createJsonResult({
        success: true,
        ...(parsed.items ? { items: readbacks } : { id: parsed.id, attrs: readbacks[0].attrs }),
        verification: { status: 'verified', method: 'attribute-readback', itemCount: items.length },
        ...(mindmapSync.length ? { mindmapSync } : {}),
    }), refreshes);
};

const handleGetAttrs: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockGetAttrsSchema.parse(rawArgs);
    const { denied } = await ensurePermissionForDocumentId(client, permMgr, parsed.id, 'read');
    if (denied) return denied;
    const result = await attributeApi.getBlockAttrs(client, parsed.id);
    return createJsonResult(result);
};

const handleInfo: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockInfoSchema.parse(rawArgs);
    const { denied } = await ensurePermissionForDocumentId(client, permMgr, parsed.id, 'read');
    if (denied) return denied;
    const result = await blockApi.getBlockInfo(client, parsed.id);
    return createJsonResult(result);
};

const handleBreadcrumb: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockBreadcrumbSchema.parse(rawArgs);
    const { denied } = await ensurePermissionForDocumentId(client, permMgr, parsed.id, 'read');
    if (denied) return denied;
    const result = await blockApi.getBlockBreadcrumb(client, parsed.id, parsed.excludeTypes);
    return createJsonResult(result);
};

const handleDom: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockDomSchema.parse(rawArgs);
    const { denied } = await ensurePermissionForDocumentId(client, permMgr, parsed.id, 'read');
    if (denied) return denied;
    const result = await blockApi.getBlockDOM(client, parsed.id);
    return createJsonResult(result);
};

const handleDocsInfo: BlockActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = BlockDocsInfoSchema.parse(rawArgs);
    const ids = parsed.ids ?? [parsed.id!];
    for (const id of ids) {
        const { denied } = await ensurePermissionForDocumentId(client, permMgr, id, 'read');
        if (denied) return denied;
    }
    const result = await blockApi.getDocsInfo(client, ids, parsed.refCount ?? false, parsed.av ?? false);
    return createJsonResult(result);
};

export const BLOCK_ACTION_HANDLERS: Record<BlockAction, BlockActionHandler> = {
    insert: handleInsert,
    prepend: handlePrepend,
    append: handleAppend,
    update: handleUpdate,
    replace: handleReplace,
    patch_table: handlePatchTable,
    move: handleMove,
    get_kramdown: handleGetKramdown,
    batch_kramdown: handleBatchKramdown,
    get_children: handleGetChildren,
    transfer_references: handleTransferReferences,
    set_attrs: handleSetAttrs,
    get_attrs: handleGetAttrs,
    info: handleInfo,
    breadcrumb: handleBreadcrumb,
    dom: handleDom,
    docs_info: handleDocsInfo,
};
