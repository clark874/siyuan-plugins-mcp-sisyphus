import * as blockApi from '../../api/block';
import { encodeKernelJson } from '../../api/client';
import * as documentApi from '../../api/document';
import * as notebookApi from '../../api/notebook';
import { querySQL } from '../../api/search';
import { AGENT_MEMORY_VIRTUAL_PATH, USER_RULES_VIRTUAL_PATH, loadToolConfigFromApiFile, writeAgentSiyuanMemory, type FsAction } from '../../core/config';
import {
    FsLsSchema,
    FsMvSchema,
    FsReorderSchema,
    FsReplaceSchema,
    FsReadSchema,
    FsRmSchema,
    FsSearchSchema,
    FsTreeSchema,
    FsWriteSchema,
} from '../../core/types';
import { ensurePermissionForNotebook, escapeSqlString, listChildDocumentsByPath } from '../internal/context';
import type { ToolActionHandler } from '../internal/define-tool';
import {
    FS_MOVE_TARGET,
    getFsPathErrorCode,
    resolveFsCreateTarget,
    resolveFsDestinationTarget,
    resolveFsScopePath,
    type FsDocumentPath,
    type FsScopePath,
} from '../internal/helpers/fs-path';
import { applyDocumentReorder, readDocumentReorderState, resolveFsReorderOrder } from '../internal/helpers/document-reorder';
import { listDocumentSubtreeNodes, listNotebookRootTreeNodes, type NotebookRootTreeError } from '../internal/helpers/doc-tree';
import { applyExactReplaceEdits } from '../internal/replace';
import { createJsonResult, createPaginatedResult, type ToolResult } from '../internal/shared';
import { applyUiRefresh } from '../internal/ui-refresh';
import { applyDocumentKramdownDomReplacements, createFootnoteReferenceHint, createSiyuanBlockLinkHint, createUnresolvedBlockRefHint, hasBlockRefIdFallbackAnchors, hasFootnoteReferences, hasSiyuanBlockLinks, stripRedundantTitleHeading, toEditableMarkdownBlock } from '../internal/kramdown-safe';
import {
    createSyntheticDocumentBlockWindow,
    listDocumentBlocksInTreeOrder,
    readDocumentBlockWindow,
    type DocumentBlockWindow,
    type OrderedDocumentBlock,
} from '../internal/document-kramdown';
import { normalizeMarkdownInputRefs, normalizeReplaceEditsRefs } from '../internal/markdown-input';
import { summarizeMarkdownDiff } from '../../core/write-diagnostics';
import PromiseLimitPool from '../../shared/promise-pool';
import { handleKnowledgeFsWrite } from './knowledge-write';

type FsActionHandler = ToolActionHandler;

interface FsListItem {
    name: string;
    path: string;
    children: number;
    virtual?: boolean;
}

interface ExportedMarkdownPayload {
    content: string;
    hPath?: string;
}

const AV_ID_ATTR_PATTERN = /\bdata-av-id=(?:"([^"]+)"|'([^']+)')/i;
const NON_FIDELITY_BLOCK_TYPES = new Set([
    's',
    'av',
    'iframe',
    'widget',
    'query_embed',
    'html',
    'video',
    'audio',
]);

function isNonFidelityBlockType(type: string | undefined): boolean {
    return Boolean(type && NON_FIDELITY_BLOCK_TYPES.has(type));
}

function createFsNonFidelityHint(blocks: Array<{ type?: string }>): Record<string, unknown> {
    const complexBlockTypes = Array.from(new Set(blocks
        .map((block) => block.type)
        .filter((type): type is string => isNonFidelityBlockType(type))));
    if (complexBlockTypes.length === 0) return {};
    return {
        nonFidelityWarning: 'fs is intentionally limited to pure Markdown-style document operations. This document contains SiYuan-native structures; inspect or modify those blocks with advanced tools instead of fs.',
        complexBlockTypes,
        recommendedReads: ['block.dom'],
    };
}

function findComplexFsBlocks(blocks: Array<{ id?: string; type?: string }>): Array<{ id?: string; type: string }> {
    return blocks.flatMap((block) => (
        isNonFidelityBlockType(block.type)
            ? [{ ...(block.id ? { id: block.id } : {}), type: block.type! }]
            : []
    ));
}

function isFsReplaceCandidateBlock(block: { type?: string }): boolean {
    return Boolean(block.type && !isNonFidelityBlockType(block.type));
}

function createComplexBlocksNotSupportedResult(
    action: 'write' | 'replace',
    path: string,
    documentId: string,
    complexBlocks: Array<{ id?: string; type: string }>,
): ToolResult {
    return {
        content: [{
            type: 'text',
            text: JSON.stringify({
                error: {
                    type: 'complex_blocks_not_supported_by_fs',
                    message: `fs.${action} is limited to pure Markdown documents and will not modify documents containing SiYuan-native complex blocks.`,
                    path,
                    id: documentId,
                    complexBlocks,
                    recommendedTools: ['block.dom', 'block.update', 'block.append', 'av'],
                    hint: 'Use fs for pure Markdown content only. For database blocks, super blocks, embeds, widgets, HTML/media, or precise native structure changes, inspect with block.dom and edit with the matching advanced tool.',
                },
            }, null, 2),
        }],
        isError: true,
    };
}

/**
 * 整篇覆写会静默删除的结构化资产包括：块命名锚点、治理属性、备注、
 * 书签、样式和外部入链目标。这些数据不属于普通 Markdown 正文，
 * 因此仅扫描块类型无法识别；即使文档只含标题、段落和代码块，
 * 也可能是必须保留稳定块 ID 的知识资产载体。
 *
 * 实时块树与直接属性接口是写入前的事实源，用于消除 SQL 索引延迟窗口；
 * SQL 仅补充历史属性投影和引用关系。文档根块不会被正文覆写删除，
 * 因而明确排除，避免文档级属性造成无意义拒绝。
 */
interface StructuredAssetBlock {
    id: string;
    assetKinds: string[];
}

const STRUCTURED_ASSET_MAX_REPORTED = 50;
const OVERWRITE_SCAN_MAX_BLOCKS = 10_000;
const OVERWRITE_SCAN_BATCH_SIZE = 128;
const OVERWRITE_CHILD_SCAN_CONCURRENCY = 16;
const OVERWRITE_ATTR_FALLBACK_CONCURRENCY = 8;
const CHILD_CONTAINER_BLOCK_TYPES = new Set(['l', 'i', 'b', 'callout', 's', 't', 'table']);
const PRESERVED_METADATA_ATTRS = new Set(['name', 'alias', 'memo', 'bookmark', 'style']);

function escapeSqlLiteral(value: string): string {
    return value.replace(/'/g, "''");
}

interface LiveDocumentBlock {
    id: string;
    type?: string;
}

function normalizeLiveBlock(value: unknown): LiveDocumentBlock | null {
    if (!value || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    if (typeof record.id !== 'string' || record.id.length === 0) return null;
    return {
        id: record.id,
        ...(typeof record.type === 'string' && record.type.length > 0 ? { type: record.type } : {}),
    };
}

/**
 * 枚举整篇覆写即将删除的实时后代块。
 *
 * 此处不能复用面向展示的树序遍历器：后者把列表、引述和表格视为
 * 自包含 Markdown，因而不会暴露其内部嵌套的思源原生块。
 */
async function listLiveDocumentDescendantsForOverwrite(
    client: Parameters<ToolActionHandler>[0]['client'],
    documentId: string,
): Promise<LiveDocumentBlock[]> {
    const result: LiveDocumentBlock[] = [];
    const visited = new Set<string>([documentId]);
    const pendingParents = [documentId];

    while (pendingParents.length > 0) {
        const parents = pendingParents.splice(0, OVERWRITE_CHILD_SCAN_CONCURRENCY);
        const childGroups = await Promise.all(parents.map((parentId) => blockApi.getChildBlocks(client, parentId)));
        for (const children of childGroups) {
            for (const value of children) {
                const block = normalizeLiveBlock(value);
                if (!block || visited.has(block.id)) continue;
                visited.add(block.id);
                result.push(block);
                if (result.length > OVERWRITE_SCAN_MAX_BLOCKS) {
                    throw new Error(`fs.write overwrite safety scan exceeded ${OVERWRITE_SCAN_MAX_BLOCKS} descendant blocks; refusing to continue.`);
                }
                if (block.type && CHILD_CONTAINER_BLOCK_TYPES.has(block.type)) {
                    pendingParents.push(block.id);
                }
            }
        }
    }

    return result;
}

function metadataAssetKind(name: string, value: unknown): string | null {
    if (typeof value !== 'string' || value.trim().length === 0) return null;
    if (PRESERVED_METADATA_ATTRS.has(name)) return name;
    if (name.startsWith('custom-')) return 'custom-attrs';
    return null;
}

async function readLiveBlockAttrs(
    client: Parameters<ToolActionHandler>[0]['client'],
    ids: string[],
): Promise<Record<string, Record<string, string>>> {
    try {
        return await blockApi.batchGetBlockAttrs(client, ids);
    } catch {
        // 思源 3.1.0 以前没有批量接口；保留逐块实时回读以兼容插件声明的最低版本。
        const pool = new PromiseLimitPool<{ id: string; attrs: Record<string, string> }>(OVERWRITE_ATTR_FALLBACK_CONCURRENCY);
        for (const id of ids) {
            pool.add(async () => ({ id, attrs: await blockApi.getBlockAttrs(client, id) }));
        }
        const entries = await pool.awaitAll();
        return Object.fromEntries(entries.map(({ id, attrs }) => [id, attrs]));
    }
}

async function findStructuredAssetBlocks(
    client: Parameters<ToolActionHandler>[0]['client'],
    documentId: string,
    liveBlocks: LiveDocumentBlock[],
): Promise<StructuredAssetBlock[]> {
    if (!documentId) return [];
    const safeDocumentId = escapeSqlLiteral(documentId);

    const assetKindsById = new Map<string, Set<string>>();
    const addAssetKind = (blockId: unknown, kind: string) => {
        if (typeof blockId !== 'string' || blockId.length === 0) return;
        const existing = assetKindsById.get(blockId) ?? new Set<string>();
        existing.add(kind);
        assetKindsById.set(blockId, existing);
    };

    // 通过 blocks.root_id 补充历史索引，覆盖列表项、表格单元格与引述内部块。
    const liveAttrsById: Record<string, Record<string, string>> = {};
    for (let start = 0; start < liveBlocks.length; start += OVERWRITE_SCAN_BATCH_SIZE) {
        const ids = liveBlocks.slice(start, start + OVERWRITE_SCAN_BATCH_SIZE).map((block) => block.id);
        const batch = await readLiveBlockAttrs(client, ids);
        for (const id of ids) {
            if (!batch || !Object.prototype.hasOwnProperty.call(batch, id)) {
                throw new Error(`fs.write overwrite safety scan could not read live attributes for block ${id}; refusing to continue.`);
            }
        }
        Object.assign(liveAttrsById, batch ?? {});
    }
    for (const block of liveBlocks) {
        const attrs = liveAttrsById[block.id] ?? {};
        for (const [name, value] of Object.entries(attrs)) {
            const kind = metadataAssetKind(name, value);
            if (kind) addAssetKind(block.id, kind);
        }
    }

    const [attributeRows, inboundRefRows] = await Promise.all([
        querySQL(client,
            `SELECT a.block_id AS block_id, a.name AS name
             FROM attributes a
             INNER JOIN blocks b ON a.block_id = b.id
             WHERE b.root_id = '${safeDocumentId}'
               AND a.block_id <> '${safeDocumentId}'
               AND (a.name IN ('name', 'alias', 'memo', 'bookmark', 'style') OR a.name LIKE 'custom-%')
             LIMIT 1000`),
        querySQL(client,
            `SELECT DISTINCT r.def_block_id AS def_block_id
             FROM refs r
             INNER JOIN blocks b ON r.def_block_id = b.id
             WHERE b.root_id = '${safeDocumentId}'
               AND r.def_block_id <> '${safeDocumentId}'
             LIMIT 1000`),
    ]);

    for (const row of attributeRows) {
        const record = row as { block_id?: unknown; name?: unknown } | null;
        if (!record || typeof record.name !== 'string') continue;
        if (PRESERVED_METADATA_ATTRS.has(record.name)) {
            addAssetKind(record.block_id, record.name);
        } else if (record.name.startsWith('custom-')) {
            addAssetKind(record.block_id, 'custom-attrs');
        }
    }
    for (const row of inboundRefRows) {
        const record = row as { def_block_id?: unknown } | null;
        if (record) addAssetKind(record.def_block_id, 'inbound-ref');
    }

    return Array.from(assetKindsById.entries()).map(([id, kinds]) => ({
        id,
        assetKinds: Array.from(kinds).sort(),
    }));
}

function createStructuredAssetsOverwriteRejectedResult(
    path: string,
    documentId: string,
    assetBlocks: StructuredAssetBlock[],
): ToolResult {
    return {
        content: [{
            type: 'text',
            text: JSON.stringify({
                error: {
                    type: 'structured_assets_overwrite_rejected',
                    message: 'fs.write overwrite would destroy block metadata or reference targets that live outside the Markdown body. Whole-document overwrite is hard-rejected for this document.',
                    path,
                    id: documentId,
                    protectedBlockCount: assetBlocks.length,
                    protectedBlocks: assetBlocks.slice(0, STRUCTURED_ASSET_MAX_REPORTED),
                    truncated: assetBlocks.length > STRUCTURED_ASSET_MAX_REPORTED,
                    recommendedTools: ['block.update', 'block.append', 'block.prepend', 'block.insert', 'fs.replace', 'timeline'],
                    recommendedFlow: 'Use block-level incremental edits on stable block IDs. If a full structural rebuild is genuinely required, follow plan → snapshot (timeline) → confirm → apply → verify, and export the block/attribute/AV binding manifest first.',
                },
            }, null, 2),
        }],
        isError: true,
    };
}

function stripSySuffix(name: string | undefined): string | undefined {
    return typeof name === 'string' ? name.replace(/\.sy$/, '') : undefined;
}

function lastSegment(path: string | undefined): string | undefined {
    if (!path) return undefined;
    return path.split('/').filter(Boolean).at(-1);
}

function joinHumanPath(parent: string, name: string): string {
    const base = parent === '/' ? '' : parent.replace(/\/+$/, '');
    return `${base}/${name.replace(/^\/+/, '')}`;
}

function normalizeFsPath(path: string): string {
    const trimmed = path.trim();
    if (!trimmed) throw new Error('fs path must not be empty.');
    const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    const collapsed = withLeadingSlash.replace(/\/+/g, '/');
    return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

const VIRTUAL_ROOT_FILES = [AGENT_MEMORY_VIRTUAL_PATH, USER_RULES_VIRTUAL_PATH] as const;
type VirtualRootFilePath = typeof VIRTUAL_ROOT_FILES[number];

export function getVirtualRootFilePath(path: string): VirtualRootFilePath | null {
    const normalized = normalizeFsPath(path);
    return VIRTUAL_ROOT_FILES.find((virtualPath) => normalized === virtualPath) ?? null;
}

function getVirtualRootFileDescendantPath(path: string): VirtualRootFilePath | null {
    const normalized = normalizeFsPath(path);
    return VIRTUAL_ROOT_FILES.find((virtualPath) => normalized.startsWith(`${virtualPath}/`)) ?? null;
}

function assertNotVirtualRootFileDescendant(path: string) {
    const virtualPath = getVirtualRootFileDescendantPath(path);
    if (virtualPath) {
        throw new Error(`${virtualPath} is a virtual file and has no children.`);
    }
}

function assertUserRulesWritable(path: string) {
    const virtualPath = getVirtualRootFilePath(path) ?? getVirtualRootFileDescendantPath(path);
    if (virtualPath === USER_RULES_VIRTUAL_PATH) {
        throw new Error(`${USER_RULES_VIRTUAL_PATH} is a read-only virtual file. Edit user rules in the plugin settings.`);
    }
}

function createVirtualListItem(path: VirtualRootFilePath): FsListItem {
    return {
        name: path.slice(1),
        path,
        children: 0,
        virtual: true,
    };
}

function createVirtualTreeNode(path: VirtualRootFilePath): { name: string; path: string; children: unknown[]; virtual: true } {
    return {
        name: path.slice(1),
        path,
        children: [],
        virtual: true,
    };
}

function canonicalNotebookPath(notebookName: string, hPath: string): string {
    return hPath === '/'
        ? `/${notebookName}`
        : `/${notebookName}${hPath}`;
}

function createFsRootTreeError(notebookName: string, error: NotebookRootTreeError): Record<string, unknown> {
    const name = error.name ?? 'Unknown document';
    return {
        type: error.type,
        name,
        path: joinHumanPath(`/${notebookName}`, name),
        message: 'Failed to read this document subtree.',
    };
}

function compactChild(parentPath: string, child: { name?: string; path: string; subFileCount?: number; count?: number }): FsListItem {
    const name = stripSySuffix(child.name) ?? stripSySuffix(lastSegment(child.path)) ?? child.path;
    return {
        name,
        path: joinHumanPath(parentPath, name),
        children: child.subFileCount ?? child.count ?? 0,
    };
}

async function listReadableNotebooks(client: Parameters<FsActionHandler>[0]['client'], permMgr: Parameters<FsActionHandler>[0]['permMgr']) {
    await permMgr.reload();
    const result = await notebookApi.listNotebooks(client);
    return result.notebooks.filter((notebook) => permMgr.canRead(notebook.id));
}

async function listScopeChildren(client: Parameters<FsActionHandler>[0]['client'], scope: FsScopePath): Promise<FsListItem[]> {
    if (scope.type === 'root') return [];
    const children = await listChildDocumentsByPath(client, scope.notebook, scope.storagePath);
    return children.map((child) => compactChild(scope.canonicalPath, child));
}

function deriveTreeNodeFallback(node: Record<string, unknown>, parentPath: string): { name: string; path: string } {
    const name = stripSySuffix(typeof node.name === 'string' ? node.name : undefined)
        ?? stripSySuffix(lastSegment(typeof node.hPath === 'string' ? node.hPath : undefined))
        ?? stripSySuffix(lastSegment(typeof node.path === 'string' ? node.path : undefined))
        ?? (typeof node.id === 'string' ? node.id : 'Untitled');
    return {
        name,
        path: joinHumanPath(parentPath, name),
    };
}

async function normalizeTreeNodes(
    client: Parameters<FsActionHandler>[0]['client'],
    nodes: unknown,
    parentPath: string,
    notebookName: string,
    maxDepth: number,
    depth = 0,
    hPathCache = new Map<string, Promise<string>>(),
): Promise<unknown[]> {
    if (!Array.isArray(nodes)) return [];
    return Promise.all(nodes.map(async (node) => {
        const typed = node && typeof node === 'object' ? node as Record<string, unknown> : {};
        const fallback = deriveTreeNodeFallback(typed, parentPath);
        let name = fallback.name;
        let path = fallback.path;
        const id = typeof typed.id === 'string' ? typed.id : undefined;
        if (id) {
            try {
                let pending = hPathCache.get(id);
                if (!pending) {
                    pending = documentApi.getHPathByID(client, id);
                    hPathCache.set(id, pending);
                }
                const hPath = await pending;
                const resolvedName = stripSySuffix(lastSegment(hPath));
                if (resolvedName) {
                    name = resolvedName;
                    path = canonicalNotebookPath(notebookName, hPath);
                }
            } catch {
                // Keep the fallback name/path when hPath lookup fails.
            }
        }
        const rawChildren = Array.isArray(typed.children) ? typed.children : [];
        const compact: Record<string, unknown> = {
            name,
            path,
        };
        if (depth >= maxDepth) {
            compact.children = rawChildren.length;
        } else {
            compact.children = await normalizeTreeNodes(
                client,
                rawChildren,
                compact.path as string,
                notebookName,
                maxDepth,
                depth + 1,
                hPathCache,
            );
        }
        return compact;
    }));
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function deriveDocumentTitle(hPath: string | undefined): string | undefined {
    const segment = stripSySuffix(lastSegment(hPath));
    return typeof segment === 'string' && segment.length > 0 ? segment : undefined;
}

function stripExportedDocumentWrapper(payload: ExportedMarkdownPayload): string {
    let content = payload.content;
    const title = deriveDocumentTitle(payload.hPath);

    if (content.startsWith('---\n')) {
        const frontMatterMatch = content.match(/^---\n[\s\S]*?\n---\n*/);
        if (frontMatterMatch) {
            content = content.slice(frontMatterMatch[0].length);
        }
    }

    if (title) {
        const headingPattern = new RegExp(`^# ${escapeRegExp(title)}\\s*\\n+`);
        content = content.replace(headingPattern, '');
    }

    return content;
}

async function overwriteDocumentBody(
    client: Parameters<FsActionHandler>[0]['client'],
    documentId: string,
    markdown: string,
) {
    const blocks = await blockApi.getChildBlocks(client, documentId);
    for (const block of blocks) {
        if (typeof block.id === 'string') {
            await blockApi.deleteBlock(client, block.id);
        }
    }
    if (markdown.trim().length > 0) {
        await blockApi.appendBlock(client, 'markdown', markdown, documentId);
    }
}

function extractAttributeViewIdFromKramdown(kramdown: string): string | undefined {
    const match = kramdown.match(AV_ID_ATTR_PATTERN);
    return match?.[1] ?? match?.[2];
}

async function listDocumentAttributeViews(
    client: Parameters<FsActionHandler>[0]['client'],
    documentId: string,
    knownBlocks?: OrderedDocumentBlock[],
): Promise<Array<{ blockID: string; avID?: string }>> {
    const blocks = knownBlocks ?? await listDocumentBlocksInTreeOrder(client, documentId);
    const avBlocks = blocks.filter((block) => block.type === 'av');
    return Promise.all(avBlocks.map(async (block) => {
        const result = await blockApi.getBlockKramdown(client, block.id);
        const kramdown = typeof result.kramdown === 'string' ? result.kramdown : '';
        return {
            blockID: block.id,
            ...(extractAttributeViewIdFromKramdown(kramdown) ? { avID: extractAttributeViewIdFromKramdown(kramdown) } : {}),
        };
    }));
}

function createFsReadWindowPayload(
    path: string,
    window: DocumentBlockWindow,
    includeBlockIds: boolean,
): Record<string, unknown> {
    const { nextBlockStart, ...payload } = window;
    if (nextBlockStart === undefined) return { path, ...payload };
    const nextWindow = {
        action: 'read',
        path,
        blockStart: nextBlockStart,
        blockLimit: window.blockLimit,
        tokenBudget: window.tokenBudget,
        ...(includeBlockIds ? { includeBlockIds: true } : {}),
    };
    return {
        path,
        ...payload,
        nextWindow,
        nextWindowHint: `Continue with fs(${JSON.stringify(nextWindow)}).`,
    };
}

function createAttributeViewFsHint(attributeViews: Array<{ blockID: string; avID?: string }>): Record<string, unknown> {
    return {
        attributeViews,
        warning: 'This document contains database/attribute-view blocks. fs is only a pure Markdown convenience layer and will not safely edit these SiYuan-native structures. Use av(action="get"|"render"|"set_cells"|"add_rows"|"remove_rows"|"add_column"|"remove_column") for rows, columns, and cells.',
        avToolHint: {
            read: 'av(action="get", id="<av-id>") or av(action="render", id="<av-id>", blockID="<database-block-id>")',
            write: 'av(action="set_cells"|"add_rows"|"remove_rows"|"add_column"|"remove_column", avID="<av-id>", ...)',
        },
    };
}

async function replaceDocumentBlocksSafely(
    client: Parameters<FsActionHandler>[0]['client'],
    documentId: string,
    edits: Array<{ old: string; new: string; replace_all?: boolean }>,
    preview = false,
) {
    const documentBlocks = await listDocumentBlocksInTreeOrder(client, documentId);
    const complexBlocks = findComplexFsBlocks(documentBlocks);
    const blocks = documentBlocks
        .filter(isFsReplaceCandidateBlock)
        .map((block) => ({ id: block.id, type: block.type }));
    if (blocks.length === 0) {
        throw new Error('fs.replace found no editable non-complex Markdown blocks in this document.');
    }

    const kramdownBlocks = await Promise.all(blocks.map(async (block) => {
        const [result, dom] = await Promise.all([
            blockApi.getBlockKramdown(client, block.id),
            blockApi.getBlockDOM(client, block.id),
        ]);
        return {
            id: block.id,
            type: block.type,
            kramdown: typeof result.kramdown === 'string' ? result.kramdown : '',
            dom: typeof dom.dom === 'string' ? dom.dom : '',
        };
    }));
    const replaced = applyDocumentKramdownDomReplacements(kramdownBlocks, edits, 'fs.replace');
    const diffPreview = preview ? {
        changedBlocks: replaced.blocks.length,
        showing: Math.min(10, replaced.blocks.length),
        blocks: replaced.blocks.slice(0, 10).map(block => ({
            id: block.id,
            ...summarizeMarkdownDiff(kramdownBlocks.find(original => original.id === block.id)!.kramdown, block.kramdown),
        })),
    } : undefined;

    for (const block of preview ? [] : replaced.blocks) {
        const shouldReparseIndexedInline = block.touchesIndexedInline && block.type !== 'l';
        await blockApi.updateBlock(
            client,
            shouldReparseIndexedInline ? 'markdown' : 'dom',
            shouldReparseIndexedInline ? block.markdown : block.dom,
            block.id,
        );
    }

    return {
        summary: replaced.summary,
        changedBlockCount: replaced.blocks.length,
        changedMarkdown: replaced.blocks.map((block) => block.markdown).join('\n'),
        skippedComplexBlocks: complexBlocks,
        diffPreview,
    };
}

export async function previewFsReplace(client: Parameters<FsActionHandler>[0]['client'], permMgr: Parameters<FsActionHandler>[0]['permMgr'], documentId: string, edit: unknown, referenceMode?: 'dynamic' | 'static' | 'preserve') {
    const edits = await normalizeReplaceEditsRefs(client, permMgr, (Array.isArray(edit) ? edit : [edit]) as Array<{ old: string; new: string; replace_all?: boolean }>, 'fs.replace', referenceMode);
    return (await replaceDocumentBlocksSafely(client, documentId, edits, true)).diffPreview;
}

/** 只查询已授权范围内的原始块文本，不渲染引用、脚注或嵌入 SQL。 */
async function collectSearchMatches(
    client: Parameters<FsActionHandler>[0]['client'],
    permMgr: Parameters<FsActionHandler>[0]['permMgr'],
    scope: FsScopePath,
    matcher: (line: string) => boolean,
    search: { query: string; regex?: boolean; caseSensitive?: boolean; matchScope?: string },
): Promise<FsSearchMatch[]> {
    const notebooks = scope.type === 'root'
        ? await listReadableNotebooks(client, permMgr)
        : [{ id: scope.notebook, name: scope.notebookName }];
    if (notebooks.length === 0) return [];
    const names = new Map(notebooks.map((notebook) => [notebook.id, notebook.name] as const));
    const conditions = [
        `box IN (${notebooks.map((notebook) => `'${escapeSqlString(notebook.id)}'`).join(',')})`,
        // 容器的 Markdown 包含后代，排除它们以免同一正文重复命中。
        `type NOT IN ('d', 'l', 'i', 'b', 's', 'callout', 'mindmap', 'mindmap_item')`,
        `markdown != ''`,
    ];
    if (!search.regex && search.query && !search.query.includes('\0')
        && (search.caseSensitive || (!search.query.includes('\\')
            && ![...search.query].some((char) => char.codePointAt(0)! > 127 && char.toLowerCase() !== char.toUpperCase())))) {
        // 内核先筛候选，JavaScript 再逐行精确验证；不把任意 JS 正则转成 Go 正则。
        // 跳过转义清理、反斜杠折叠和旧内核 Unicode 大小写表差异可能改变的查询。
        // İ 的小写会展开为 i + 组合点，保守纳入候选以免 Unicode 小写转换漏召回。
        conditions.push(search.caseSensitive
            ? `instr(markdown, '${escapeSqlString(search.query)}') > 0`
            : `markdown REGEXP '${escapeSqlString(`(?i)${escapeRegExp(search.query)}|İ`)}'`);
    }
    if (scope.type === 'document') {
        const prefix = `${scope.storagePath.slice(0, -3)}/`;
        conditions.push(`(path = '${escapeSqlString(scope.storagePath)}' OR substr(path, 1, ${prefix.length}) = '${escapeSqlString(prefix)}')`);
    }
    const matches: FsSearchMatch[] = [];
    let cursor = '';
    for (;;) {
        const rows = await querySQL(client, `SELECT id, box, hpath, markdown FROM blocks WHERE ${conditions.join(' AND ')} AND id > '${escapeSqlString(cursor)}' ORDER BY id LIMIT 512`);
        if (rows.length === 0) break;
        for (const value of rows) {
            const row = value as Record<string, unknown>;
            if (typeof row.id !== 'string' || row.id <= cursor) {
                throw new Error('块搜索分页未前进，请稍后重试。');
            }
            cursor = row.id;
            const notebookName = names.get(String(row.box));
            if (!notebookName || typeof row.hpath !== 'string' || typeof row.markdown !== 'string') continue;
            const path = `/${notebookName}${row.hpath}`;
            if (search.matchScope === 'block') {
                for (const match of collectTextSpans(row.markdown, search)) {
                    matches.push({ ...createFsSearchMatch(path, match.line, match.text), endLine: match.endLine, blockId: row.id });
                }
            } else {
                row.markdown.split(/\r?\n/).forEach((line, index) => {
                    if (matcher(line)) matches.push({ ...createFsSearchMatch(path, index + 1, line), blockId: row.id as string });
                });
            }
        }
        // 不按批次长度判断结束：内核可能施加小于 LIMIT 的返回上限。
    }
    return matches;
}

function createMatcher(query: string, regex?: boolean, caseSensitive?: boolean): (line: string) => boolean {
    if (regex) {
        const flags = caseSensitive ? '' : 'i';
        const pattern = new RegExp(query, flags);
        return (line) => pattern.test(line);
    }
    const needle = caseSensitive ? query : query.toLowerCase();
    return (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
}

type FsSearchMatch = {
    path: string;
    line: number;
    blockId?: string;
    endBlockId?: string;
    blockIds?: string[];
    endLine?: number;
    blockLine?: number;
    endBlockLine?: number;
    text: string;
    textTruncated?: true;
    originalTextLength?: number;
};

function createFsSearchMatch(path: string, lineNumber: number, line: string): FsSearchMatch {
    if (line.length <= 200) return { path, line: lineNumber, text: line };
    return {
        path,
        line: lineNumber,
        text: `${line.slice(0, 197)}...`,
        textTruncated: true,
        originalTextLength: line.length,
    };
}

/** 非行模式保留完整匹配范围；正则是否跨换行仍由调用方显式表达。 */
function collectTextSpans(content: string, search: { query: string; regex?: boolean; caseSensitive?: boolean }) {
    const matches: Array<{ start: number; end: number; line: number; endLine: number; text: string }> = [];
    let lineCursor = 0;
    let lineNumber = 1;
    const lineAt = (offset: number) => {
        while (lineCursor < offset) if (content[lineCursor++] === '\n') lineNumber += 1;
        return lineNumber;
    };
    if (!search.regex) {
        const haystack = search.caseSensitive ? content : content.toLowerCase();
        const needle = search.caseSensitive ? search.query : search.query.toLowerCase();
        let starts: Uint32Array | undefined;
        let ends: Uint32Array | undefined;
        if (haystack.length !== content.length) {
            starts = new Uint32Array(haystack.length);
            ends = new Uint32Array(haystack.length);
            let sourceOffset = 0;
            let lowerOffset = 0;
            // 匹配使用整串小写以保留 σ 等上下文规则；逐码点仅计算原文偏移。
            for (const point of content) {
                const end = sourceOffset + point.length;
                const lowerLength = point.toLowerCase().length;
                for (let index = 0; index < lowerLength; index += 1) {
                    starts[lowerOffset] = sourceOffset;
                    ends[lowerOffset++] = end;
                }
                sourceOffset = end;
            }
        }
        let cursor = 0;
        let index: number;
        while ((index = haystack.indexOf(needle, cursor)) !== -1) {
            const start = starts ? starts[index] : index;
            const end = ends ? ends[index + needle.length - 1] : index + needle.length;
            matches.push({ start, end, line: lineAt(start), endLine: lineAt(Math.max(start, end - 1)), text: content.slice(start, end) });
            cursor = index + Math.max(needle.length, 1);
        }
        return matches;
    }
    const pattern = new RegExp(search.query, search.caseSensitive ? 'g' : 'gi');
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
        const start = match.index;
        const end = start + match[0].length;
        matches.push({ start, end, line: lineAt(start), endLine: lineAt(Math.max(start, end - 1)), text: match[0] });
        if (match[0].length === 0) pattern.lastIndex += 1;
    }
    return matches;
}

async function collectDocumentSearchMatches(
    client: Parameters<FsActionHandler>[0]['client'],
    scope: FsDocumentPath,
    search: { query: string; regex?: boolean; caseSensitive?: boolean },
): Promise<FsSearchMatch[]> {
    // 沿用 fs.read 的真实树序与块类型归一化；容器的 Kramdown 已含其后代。
    const blocks = await listDocumentBlocksInTreeOrder(client, scope.id);
    if (blocks.length > 10000) throw new Error('文档跨行搜索最多读取 10000 个展示块，请缩小范围。');
    const segments: Array<{ id: string; start: number; startLine: number; lineCount: number }> = [];
    let content = '';
    let contentBytes = 0;
    let documentLine = 1;
    for (let index = 0; index < blocks.length; index += 128) {
        const batch = blocks.slice(index, index + 128);
        const values = await blockApi.getBlockKramdowns(client, batch.map((block) => block.id));
        for (const block of batch) {
            if (typeof values?.[block.id] !== 'string') throw new Error('文档块读取不完整，跨行搜索已停止，请重试。');
            const markdown = toEditableMarkdownBlock({ kramdown: values[block.id], type: block.type });
            if (!markdown) continue;
            const separator = content ? '\n\n' : '';
            contentBytes += Buffer.byteLength(markdown, 'utf8') + separator.length;
            if (contentBytes > 2 * 1024 * 1024) throw new Error('文档跨行搜索最多读取 2 MiB 正文，请缩小范围。');
            content += separator;
            documentLine += separator.length;
            const start = content.length;
            const lineCount = markdown.split('\n').length;
            segments.push({ id: block.id, start, startLine: documentLine, lineCount });
            content += markdown;
            documentLine += lineCount - 1;
        }
    }
    if (segments.length === 0) return [];
    let startIndex = 0;
    let endIndex = 0;
    return collectTextSpans(content, search).map((match) => {
        while (segments[startIndex + 1]?.start <= match.start) startIndex += 1;
        endIndex = Math.max(startIndex, endIndex);
        while (segments[endIndex + 1]?.start <= Math.max(match.start, match.end - 1)) endIndex += 1;
        const first = segments[startIndex];
        const last = segments[endIndex];
        return {
            ...createFsSearchMatch(scope.canonicalPath, match.line, match.text), endLine: match.endLine,
            blockId: first?.id, endBlockId: last?.id, blockIds: segments.slice(startIndex, endIndex + 1).map((segment) => segment.id),
            blockLine: first ? Math.max(1, Math.min(first.lineCount, match.line - first.startLine + 1)) : 1,
            endBlockLine: last ? Math.max(1, Math.min(last.lineCount, match.endLine - last.startLine + 1)) : 1,
        };
    });
}

function collectVirtualTextMatches(content: string, matcher: (line: string) => boolean, path: VirtualRootFilePath): FsSearchMatch[] {
    const matches: FsSearchMatch[] = [];
    content.split(/\r?\n/).forEach((line, index) => {
        if (matcher(line)) {
            matches.push(createFsSearchMatch(path, index + 1, line));
        }
    });
    return matches;
}

async function readAgentMemoryState(client: Parameters<FsActionHandler>[0]['client']) {
    const config = await loadToolConfigFromApiFile(client);
    return {
        content: config.agentSiyuanMemoryText ?? '',
        updatedAt: config.agentSiyuanMemoryUpdatedAt ?? '',
    };
}

async function readUserRulesState(client: Parameters<FsActionHandler>[0]['client']) {
    const config = await loadToolConfigFromApiFile(client);
    return {
        content: config.userRulesText ?? '',
    };
}

const handleLs: FsActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = FsLsSchema.parse(rawArgs);
    assertNotVirtualRootFileDescendant(parsed.path);
    const virtualPath = getVirtualRootFilePath(parsed.path);
    if (virtualPath) {
        throw new Error(`${virtualPath} is a virtual file and has no children.`);
    }
    const scope = await resolveFsScopePath(client, permMgr, parsed.path, 'read');
    if (scope.type === 'root') {
        const notebooks = await listReadableNotebooks(client, permMgr);
        const items: FsListItem[] = VIRTUAL_ROOT_FILES.map((path) => createVirtualListItem(path));
        for (const notebook of notebooks) {
            let children = 0;
            try {
                children = (await listChildDocumentsByPath(client, notebook.id, '/')).length;
            } catch {
                children = 0;
            }
            items.push({ name: notebook.name, path: `/${notebook.name}`, children });
        }
        return createJsonResult({ path: '/', items });
    }
    const denied = await ensurePermissionForNotebook(permMgr, scope.notebook, 'read');
    if (denied) return denied;
    return createJsonResult({ path: scope.canonicalPath, items: await listScopeChildren(client, scope) });
};

const handleTree: FsActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = FsTreeSchema.parse(rawArgs);
    assertNotVirtualRootFileDescendant(parsed.path);
    const virtualPath = getVirtualRootFilePath(parsed.path);
    if (virtualPath) {
        return createJsonResult({
            path: virtualPath,
            tree: [],
            virtual: true,
            maxDepth: parsed.maxDepth ?? 3,
        });
    }
    const scope = await resolveFsScopePath(client, permMgr, parsed.path, 'read');
    const maxDepth = parsed.maxDepth ?? 3;
    if (scope.type === 'root') {
        const notebooks = await listReadableNotebooks(client, permMgr);
        const tree: Array<{ name: string; path: string; children: unknown[]; virtual?: boolean }> = VIRTUAL_ROOT_FILES.map((path) => createVirtualTreeNode(path));
        const errors: Array<Record<string, unknown>> = [];
        let topLevelDocumentCount = 0;
        let failedTopLevelDocumentCount = 0;
        for (const notebook of notebooks) {
            const rootTree = await listNotebookRootTreeNodes(client, notebook.id);
            topLevelDocumentCount += rootTree.topLevelDocumentCount;
            failedTopLevelDocumentCount += rootTree.failedTopLevelDocumentCount;
            errors.push(...rootTree.errors.map((error) => createFsRootTreeError(notebook.name, error)));
            tree.push({
                name: notebook.name,
                path: `/${notebook.name}`,
                children: await normalizeTreeNodes(client, rootTree.nodes, `/${notebook.name}`, notebook.name, maxDepth),
            });
        }
        return createJsonResult({
            path: '/',
            tree,
            maxDepth,
            partial: errors.length > 0,
            errors,
            topLevelDocumentCount,
            failedTopLevelDocumentCount,
        });
    }
    const denied = await ensurePermissionForNotebook(permMgr, scope.notebook, 'read');
    if (denied) return denied;
    if (scope.type === 'notebook') {
        const rootTree = await listNotebookRootTreeNodes(client, scope.notebook);
        return createJsonResult({
            path: scope.canonicalPath,
            tree: await normalizeTreeNodes(client, rootTree.nodes, scope.canonicalPath, scope.notebookName, maxDepth),
            maxDepth,
            partial: rootTree.partial,
            errors: rootTree.errors.map((error) => createFsRootTreeError(scope.notebookName, error)),
            topLevelDocumentCount: rootTree.topLevelDocumentCount,
            failedTopLevelDocumentCount: rootTree.failedTopLevelDocumentCount,
        });
    }
    const nodes = await listDocumentSubtreeNodes(client, scope.notebook, scope.storagePath);
    return createJsonResult({
        path: scope.canonicalPath,
        tree: await normalizeTreeNodes(client, nodes, scope.canonicalPath, scope.notebookName, maxDepth),
        maxDepth,
    });
};

const handleRead: FsActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = FsReadSchema.parse(rawArgs);
    const windowOptions = {
        blockStart: parsed.blockStart,
        blockLimit: parsed.blockLimit,
        tokenBudget: parsed.tokenBudget,
        includeBlockIds: parsed.includeBlockIds,
    };
    assertNotVirtualRootFileDescendant(parsed.path);
    const virtualPath = getVirtualRootFilePath(parsed.path);
    if (virtualPath === AGENT_MEMORY_VIRTUAL_PATH) {
        const memory = await readAgentMemoryState(client);
        const window = createSyntheticDocumentBlockWindow(memory.content, windowOptions);
        return createJsonResult({
            ...createFsReadWindowPayload(AGENT_MEMORY_VIRTUAL_PATH, window, false),
            virtual: true,
            updatedAt: memory.updatedAt || null,
        });
    }
    if (virtualPath === USER_RULES_VIRTUAL_PATH) {
        const rules = await readUserRulesState(client);
        const window = createSyntheticDocumentBlockWindow(rules.content, windowOptions);
        return createJsonResult({
            ...createFsReadWindowPayload(USER_RULES_VIRTUAL_PATH, window, false),
            virtual: true,
        });
    }
    const scope = await resolveFsScopePath(client, permMgr, parsed.path, 'read');
    if (scope.type !== 'document') throw new Error(`fs.read requires a document path, got "${parsed.path}".`);
    const denied = await ensurePermissionForNotebook(permMgr, scope.notebook, 'read');
    if (denied) return denied;
    const blocks = await listDocumentBlocksInTreeOrder(client, scope.id);
    const [window, attributeViews] = await Promise.all([
        readDocumentBlockWindow(client, scope.id, windowOptions, blocks),
        listDocumentAttributeViews(client, scope.id, blocks),
    ]);
    return createJsonResult({
        ...createFsReadWindowPayload(scope.canonicalPath, window, parsed.includeBlockIds ?? false),
        ...(attributeViews.length > 0 ? createAttributeViewFsHint(attributeViews) : {}),
        ...createFsNonFidelityHint(blocks),
    });
};

export async function prepareFsWrite(
    client: Parameters<FsActionHandler>[0]['client'],
    permMgr: Parameters<FsActionHandler>[0]['permMgr'],
    rawArgs: unknown,
) {
    const parsed = FsWriteSchema.parse(rawArgs);
    assertUserRulesWritable(parsed.path);
    assertNotVirtualRootFileDescendant(parsed.path);
    if (getVirtualRootFilePath(parsed.path) === AGENT_MEMORY_VIRTUAL_PATH) {
        return { type: 'virtual', markdown: parsed.markdown } as const;
    }
    const target = await resolveFsCreateTarget(client, permMgr, parsed.path);
    const denied = await ensurePermissionForNotebook(permMgr, target.notebook, 'write');
    if (denied) return { type: 'blocked', result: denied } as const;

    let existing: FsDocumentPath | null = null;
    try {
        const resolved = await resolveFsScopePath(client, permMgr, target.canonicalPath, 'write');
        existing = resolved.type === 'document' ? resolved : null;
    } catch (error) {
        if (getFsPathErrorCode(error) !== 'not_found') throw error;
    }

    if (!existing) {
        const markdown = stripRedundantTitleHeading(await normalizeMarkdownInputRefs(client, permMgr, parsed.markdown, 'fs.write', { referenceMode: parsed.referenceMode }), target.title);
        encodeKernelJson('/api/filetree/createDocWithMd', { notebook: target.notebook, path: target.hPath, markdown });
        return { type: 'create', target, markdown } as const;
    }

    if (!parsed.overwrite) {
        throw new Error(`Document already exists at "${existing.canonicalPath}". Pass overwrite=true to replace its body.`);
    }

    const markdown = await normalizeMarkdownInputRefs(client, permMgr, parsed.markdown, 'fs.write', { referenceMode: parsed.referenceMode });
    if (markdown.trim().length > 0) {
        // 覆盖先删除旧块，因此必须提前核对追加正文的实际请求体。
        encodeKernelJson('/api/block/appendBlock', { dataType: 'markdown', data: markdown, parentID: existing.id });
    }
    const liveBlocks = await listLiveDocumentDescendantsForOverwrite(client, existing.id);
    const complexBlocks = findComplexFsBlocks(liveBlocks);
    if (complexBlocks.length > 0) {
        return { type: 'blocked', result: createComplexBlocksNotSupportedResult('write', existing.canonicalPath, existing.id, complexBlocks) } as const;
    }
    // 结构化资产扫描独立于会在列表/表格处停止的展示树序遍历。
    const structuredAssetBlocks = await findStructuredAssetBlocks(client, existing.id, liveBlocks);
    if (structuredAssetBlocks.length > 0) {
        return { type: 'blocked', result: createStructuredAssetsOverwriteRejectedResult(existing.canonicalPath, existing.id, structuredAssetBlocks) } as const;
    }
    return { type: 'overwrite', existing, markdown } as const;
}

const handleWrite: FsActionHandler = async ({ client, permMgr, rawArgs }) => {
    const prepared = await prepareFsWrite(client, permMgr, rawArgs);
    if (prepared.type === 'blocked') return prepared.result;

    const { markdown } = prepared;
    if (prepared.type === 'virtual') {
        const config = await writeAgentSiyuanMemory(client, markdown);
        return createJsonResult({
            success: true,
            path: AGENT_MEMORY_VIRTUAL_PATH,
            virtual: true,
            overwritten: true,
            updatedAt: config.agentSiyuanMemoryUpdatedAt || null,
        });
    }
    if (prepared.type === 'create') {
        const { target } = prepared;
        const id = await documentApi.createDoc(client, target.notebook, target.hPath, markdown);
        return applyUiRefresh(client, createJsonResult({
            success: true,
            path: target.canonicalPath,
            id,
            created: true,
            ...(hasSiyuanBlockLinks(markdown) ? createSiyuanBlockLinkHint() : {}),
            ...(hasFootnoteReferences(markdown) ? createFootnoteReferenceHint() : {}),
            ...(hasBlockRefIdFallbackAnchors(markdown) ? createUnresolvedBlockRefHint() : {}),
        }), [
            { type: 'reloadProtyle', id },
            { type: 'reloadFiletree' },
        ]);
    }

    const { existing } = prepared;
    const attributeViews = await listDocumentAttributeViews(client, existing.id);
    await overwriteDocumentBody(client, existing.id, markdown);
    return applyUiRefresh(client, createJsonResult({
        success: true,
        path: existing.canonicalPath,
        id: existing.id,
        overwritten: true,
        ...(hasSiyuanBlockLinks(markdown) ? createSiyuanBlockLinkHint() : {}),
        ...(hasFootnoteReferences(markdown) ? createFootnoteReferenceHint() : {}),
        ...(hasBlockRefIdFallbackAnchors(markdown) ? createUnresolvedBlockRefHint() : {}),
        ...(attributeViews.length > 0 ? createAttributeViewFsHint(attributeViews) : {}),
    }), [
        { type: 'reloadProtyle', id: existing.id },
        { type: 'reloadFiletree' },
    ]);
};

const handleReplace: FsActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = FsReplaceSchema.parse(rawArgs);
    assertUserRulesWritable(parsed.path);
    assertNotVirtualRootFileDescendant(parsed.path);
    const virtualPath = getVirtualRootFilePath(parsed.path);
    if (virtualPath === AGENT_MEMORY_VIRTUAL_PATH) {
        const memory = await readAgentMemoryState(client);
        const originalContent = memory.content;
        const edits = Array.isArray(parsed.edit) ? parsed.edit : [parsed.edit];
        const { content: nextContent, summary } = applyExactReplaceEdits(originalContent, edits, 'fs.replace');
        const changed = nextContent !== originalContent;
        let updatedAt = memory.updatedAt;
        if (changed) {
            const config = await writeAgentSiyuanMemory(client, nextContent);
            updatedAt = config.agentSiyuanMemoryUpdatedAt;
        }
        return createJsonResult({
            success: true,
            path: AGENT_MEMORY_VIRTUAL_PATH,
            virtual: true,
            changed,
            editsApplied: summary.length,
            replacements: summary,
            updatedAt: updatedAt || null,
        });
    }
    const scope = await resolveFsScopePath(client, permMgr, parsed.path, 'write');
    if (scope.type !== 'document') throw new Error(`fs.replace requires a document path, got "${parsed.path}".`);
    const denied = await ensurePermissionForNotebook(permMgr, scope.notebook, 'write');
    if (denied) return denied;

    const edits = await normalizeReplaceEditsRefs(client, permMgr, Array.isArray(parsed.edit) ? parsed.edit : [parsed.edit], 'fs.replace', parsed.referenceMode);
    const replaceResult = await replaceDocumentBlocksSafely(client, scope.id, edits);
    const { summary, changedBlockCount, changedMarkdown, skippedComplexBlocks } = replaceResult;
    const changed = changedBlockCount > 0;

    return applyUiRefresh(client, createJsonResult({
        success: true,
        path: scope.canonicalPath,
        changed,
        editsApplied: summary.length,
        replacements: summary,
        ...(skippedComplexBlocks.length > 0 ? {
            warning: 'This document contains SiYuan-native complex blocks. fs.replace edited only matched non-complex Markdown blocks; complex blocks were skipped.',
            skippedComplexBlocks,
            recommendedTools: ['block.dom', 'block.update', 'av'],
        } : {}),
        ...(hasSiyuanBlockLinks(changedMarkdown) ? createSiyuanBlockLinkHint() : {}),
        ...(hasFootnoteReferences(changedMarkdown) ? createFootnoteReferenceHint() : {}),
        ...(hasBlockRefIdFallbackAnchors(changedMarkdown) ? createUnresolvedBlockRefHint() : {}),
    }), changed ? [
        { type: 'reloadProtyle', id: scope.id },
        { type: 'reloadFiletree' },
    ] : []);
};

const handleRm: FsActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = FsRmSchema.parse(rawArgs);
    assertUserRulesWritable(parsed.path);
    assertNotVirtualRootFileDescendant(parsed.path);
    const virtualPath = getVirtualRootFilePath(parsed.path);
    if (virtualPath === AGENT_MEMORY_VIRTUAL_PATH) {
        const config = await writeAgentSiyuanMemory(client, '');
        return createJsonResult({
            success: true,
            path: AGENT_MEMORY_VIRTUAL_PATH,
            virtual: true,
            cleared: true,
            updatedAt: config.agentSiyuanMemoryUpdatedAt || null,
        });
    }
    const scope = await resolveFsScopePath(client, permMgr, parsed.path, 'delete');
    if (scope.type !== 'document') throw new Error(`fs.rm requires a document path, got "${parsed.path}".`);
    const denied = await ensurePermissionForNotebook(permMgr, scope.notebook, 'delete');
    if (denied) return denied;
    await documentApi.removeDocByID(client, scope.id);
    return applyUiRefresh(client, createJsonResult({ success: true, id: scope.id, path: scope.canonicalPath }), [
        { type: 'reloadProtyle', id: scope.id },
        { type: 'reloadFiletree' },
    ]);
};

const handleMv: FsActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = FsMvSchema.parse(rawArgs);
    assertUserRulesWritable(parsed.from);
    assertUserRulesWritable(parsed.to);
    if (getVirtualRootFilePath(parsed.from) === AGENT_MEMORY_VIRTUAL_PATH
        || getVirtualRootFilePath(parsed.to) === AGENT_MEMORY_VIRTUAL_PATH
        || getVirtualRootFileDescendantPath(parsed.from) === AGENT_MEMORY_VIRTUAL_PATH
        || getVirtualRootFileDescendantPath(parsed.to) === AGENT_MEMORY_VIRTUAL_PATH) {
        throw new Error(`${AGENT_MEMORY_VIRTUAL_PATH} is a fixed virtual file and cannot be moved or renamed.`);
    }
    const source = await resolveFsScopePath(client, permMgr, parsed.from, 'write');
    if (source.type !== 'document') throw new Error(`fs.mv source must be a document path, got "${parsed.from}".`);
    const destination = await resolveFsDestinationTarget(client, permMgr, parsed.to);
    const sourceDenied = await ensurePermissionForNotebook(permMgr, source.notebook, 'write');
    if (sourceDenied) return sourceDenied;
    const destinationDenied = await ensurePermissionForNotebook(permMgr, destination.notebook, 'write');
    if (destinationDenied) return destinationDenied;
    const target = {
        notebook: destination.notebook,
        path: `${destination.parentStoragePath.replace(/(?:\.sy)?\/?$/, '')}/${source.id}.sy`,
        hPath: destination.hPath,
    };
    try {
        const existingDestination = await resolveFsScopePath(client, permMgr, destination.canonicalPath, 'write');
        if (existingDestination.type === 'document' && existingDestination.id !== source.id) {
            throw new Error(`Destination already exists at "${destination.canonicalPath}".`);
        }
    } catch (error) {
        if (error instanceof Error && error.message.startsWith('Destination already exists')) {
            throw error;
        }
    }

    const changed = source.notebook !== target.notebook || source.storagePath !== target.path || source.hPath !== target.hPath;
    if (changed) {
        if (source.notebook !== target.notebook || source.storagePath !== target.path) {
            await documentApi.moveDocsByID(client, [source.id], destination.parentId ?? destination.notebook);
        }
        if (source.name !== destination.title) {
            await documentApi.renameDocByID(client, source.id, destination.title);
        }
    }
    const result = await applyUiRefresh(client, createJsonResult({
        success: true,
        id: source.id,
        path: source.canonicalPath,
        movedTo: destination.canonicalPath,
        changed,
    }), changed ? [
        { type: 'reloadProtyle', id: source.id },
        { type: 'reloadFiletree' },
    ] : []);
    return Object.assign(result, { [FS_MOVE_TARGET]: target });
};

const handleReorder: FsActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = FsReorderSchema.parse(rawArgs);
    assertNotVirtualRootFileDescendant(parsed.path);
    if (getVirtualRootFilePath(parsed.path)) {
        throw new Error('fs.reorder requires a notebook or parent document path, not a virtual file.');
    }
    const scope = await resolveFsScopePath(client, permMgr, parsed.path, 'write');
    if (scope.type === 'root') {
        throw new Error('fs.reorder cannot reorder notebook roots. Provide /<notebook name> or a parent document path.');
    }
    const denied = await ensurePermissionForNotebook(permMgr, scope.notebook, 'write');
    if (denied) return denied;
    const parentID = scope.type === 'document' ? scope.id : scope.notebook;
    const state = await readDocumentReorderState(client, scope.notebook, parentID, scope.storagePath);
    const { currentPaths, orderedPaths, orderedIDs } = resolveFsReorderOrder(state, scope.notebookName, parsed.orderedPaths);
    const result = await applyDocumentReorder(client, state, orderedIDs);
    const previousPaths = result.previousOrder.map((id) => currentPaths[state.children.findIndex((child) => child.id === id)]);
    return applyUiRefresh(client, createJsonResult({
        success: true,
        path: scope.canonicalPath,
        parentID,
        notebook: scope.notebook,
        changed: result.changed,
        orderChanged: result.orderChanged,
        sortModeChanged: result.sortModeChanged,
        previousOrder: previousPaths,
        order: orderedPaths,
    }), [{ type: 'reloadFiletree' }]);
};

const handleSearch: FsActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = FsSearchSchema.parse(rawArgs);
    assertNotVirtualRootFileDescendant(parsed.path);
    const matchScope = parsed.matchScope ?? 'line';
    if (matchScope !== 'line' && !parsed.query) throw new Error('跨行搜索需要非空查询。');
    if (matchScope !== 'line' && getVirtualRootFilePath(parsed.path)) throw new Error('虚拟文件搜索仅支持 matchScope=line。');
    const matcher = createMatcher(parsed.query, parsed.regex, parsed.caseSensitive);
    const virtualPath = getVirtualRootFilePath(parsed.path);
    if (virtualPath === AGENT_MEMORY_VIRTUAL_PATH) {
        const memory = await readAgentMemoryState(client);
        const matches = collectVirtualTextMatches(memory.content, matcher, AGENT_MEMORY_VIRTUAL_PATH);
        const page = parsed.page ?? 1;
        const pageSize = parsed.pageSize ?? 50;
        const pageCount = Math.max(1, Math.ceil(matches.length / pageSize));
        const normalizedPage = Math.min(page, pageCount);
        const start = (normalizedPage - 1) * pageSize;
        return createPaginatedResult(matches.slice(start, start + pageSize), {
            total: matches.length,
            page: normalizedPage,
            pageSize,
            pageCount,
            hasNextPage: normalizedPage < pageCount,
        }, {
            path: AGENT_MEMORY_VIRTUAL_PATH,
            virtual: true,
            updatedAt: memory.updatedAt || null,
            query: parsed.query,
            regex: parsed.regex ?? false,
            caseSensitive: parsed.caseSensitive ?? false,
        });
    }
    if (virtualPath === USER_RULES_VIRTUAL_PATH) {
        const rules = await readUserRulesState(client);
        const matches = collectVirtualTextMatches(rules.content, matcher, USER_RULES_VIRTUAL_PATH);
        const page = parsed.page ?? 1;
        const pageSize = parsed.pageSize ?? 50;
        const pageCount = Math.max(1, Math.ceil(matches.length / pageSize));
        const normalizedPage = Math.min(page, pageCount);
        const start = (normalizedPage - 1) * pageSize;
        return createPaginatedResult(matches.slice(start, start + pageSize), {
            total: matches.length,
            page: normalizedPage,
            pageSize,
            pageCount,
            hasNextPage: normalizedPage < pageCount,
        }, {
            path: USER_RULES_VIRTUAL_PATH,
            virtual: true,
            query: parsed.query,
            regex: parsed.regex ?? false,
            caseSensitive: parsed.caseSensitive ?? false,
        });
    }
    const scope = await resolveFsScopePath(client, permMgr, parsed.path, 'read');
    if (scope.type !== 'root') {
        const denied = await ensurePermissionForNotebook(permMgr, scope.notebook, 'read');
        if (denied) return denied;
    }

    if (matchScope === 'document' && scope.type !== 'document') throw new Error('matchScope=document 需要明确的单文档路径，不支持笔记本或根目录。');
    const matches: FsSearchMatch[] = [];
    if (scope.type === 'root') {
        matches.push(...collectVirtualTextMatches((await readAgentMemoryState(client)).content, matcher, AGENT_MEMORY_VIRTUAL_PATH));
        matches.push(...collectVirtualTextMatches((await readUserRulesState(client)).content, matcher, USER_RULES_VIRTUAL_PATH));
    }
    const contentMatches = matchScope === 'document'
        ? await collectDocumentSearchMatches(client, scope as FsDocumentPath, parsed)
        : await collectSearchMatches(client, permMgr, scope, matcher, parsed);
    for (const match of contentMatches) matches.push(match);

    const page = parsed.page ?? 1;
    const pageSize = parsed.pageSize ?? 50;
    const pageCount = Math.max(1, Math.ceil(matches.length / pageSize));
    const normalizedPage = Math.min(page, pageCount);
    const start = (normalizedPage - 1) * pageSize;
    return createPaginatedResult(matches.slice(start, start + pageSize), {
        total: matches.length,
        page: normalizedPage,
        pageSize,
        pageCount,
        hasNextPage: normalizedPage < pageCount,
    }, {
        path: scope.canonicalPath,
        source: 'block-markdown',
        lineBasis: matchScope === 'document' ? 'document' : 'block',
        matchScope,
        query: parsed.query,
        regex: parsed.regex ?? false,
        caseSensitive: parsed.caseSensitive ?? false,
    });
};

export const FS_ACTION_HANDLERS: Record<FsAction, FsActionHandler> = {
    ls: handleLs,
    tree: handleTree,
    read: handleRead,
    write: handleWrite,
    write_atoms: handleKnowledgeFsWrite,
    link_knowledge: handleKnowledgeFsWrite,
    replace: handleReplace,
    rm: handleRm,
    mv: handleMv,
    reorder: handleReorder,
    search: handleSearch,
};
