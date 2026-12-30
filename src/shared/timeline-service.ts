import { scopedTimelineTags } from './timeline-tags';
import type { TimelineJournal, TimelineProgress } from '../core/write-safety-ledger';
import { randomUUID } from 'node:crypto';
import * as blockApi from '../api/block';
import { WriteOutcomeUnknownError, type SiYuanClient } from '../api/client';
import * as repoApi from '../api/repo';
import {
    diffSnapshotBlocks,
    getBlockDiffLineStats,
    getRestoreBlockPayload,
    getRestoreInsertPlan,
    getSnapshotFileId,
    getUpdateBlockPayload,
    type BlockDiffEntry,
    type SnapshotBlock,
} from '../ui/version-control/block-diff';
import {
    createGlobalTimelineTagName,
    createTimelineTagName,
    extractTimelineDocumentId,
    getDocumentTimelineTagNonce,
    isGlobalTimelineTag,
    isTimelineNodeRecordPayloadValid,
    parseTimelineNodeRecords,
    reconcileDocumentTimelineNodes,
    serializeTimelineNodeRecords,
    sortSnapshotsNewestFirst,
    sortTimelineNodesNewestFirst,
    TIMELINE_NODE_ATTR_KEY,
    TIMELINE_TAG_PREFIX,
    type TimelineNodeRecord,
    type TimelineNodeScope,
    type TimelineSnapshot,
} from '../ui/version-control/timeline';

export type TimelineListScope = TimelineNodeScope | 'all';

export interface TimelineNodePage {
    nodes: TimelineNodeRecord[];
    page: number;
    pageSize: number;
    total: number;
    pageCount: number;
    hasMore: boolean;
    coverage: 'document_index' | 'repo_tags';
    reconciliation?: 'timed_out';
}

export interface TimelineNodeCreateResult {
    node: TimelineNodeRecord | null;
    documentId?: string;
    snapshotId?: string;
    partialFailure?: TimelineNodeCreateFailure;
}

interface TimelineNodeCreateFailure {
    documentId: string;
    tag: string;
    stage: 'tag' | 'document_index';
    message: string;
    recoverableFromTag: boolean;
}

export interface DocumentTimelineCreateResult {
    snapshotId: string;
    nodes: Array<{ documentId: string; node: TimelineNodeRecord }>;
    partialFailure?: TimelineNodeCreateFailure[];
}

export interface TimelineComparisonChange {
    changeKey: string;
    status: BlockDiffEntry['status'];
    old?: TimelineComparisonBlock;
    current?: TimelineComparisonBlock;
    rollbackable: boolean;
    reason?: string;
}

export interface TimelineComparisonBlock {
    id?: string;
    parentID?: string;
    rootID?: string;
    type?: string;
    subtype?: string;
    markdown: string;
    order: number;
    depth: number;
}

export interface TimelineComparisonResult {
    node: TimelineNodeRecord;
    documentId: string;
    baselineDocumentFound: boolean;
    currentSnapshotId: null;
    currentSource: 'live_document' | 'deleted_document';
    noChanges: boolean;
    stats: {
        addedLines: number;
        removedLines: number;
        changedBlocks: number;
        rollbackableBlocks: number;
    };
    changes: TimelineComparisonChange[];
    page: number;
    pageSize: number;
    total: number;
    pageCount: number;
    hasMore: boolean;
}

interface InternalTimelineComparison extends TimelineComparisonResult {
    oldFile?: repoApi.RepoSnapshotFileChange;
    oldFileId: string;
    allEntries: BlockDiffEntry[];
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function normalizePage(page = 1, pageSize = 20): { page: number; pageSize: number } {
    return {
        page: Math.max(1, Math.floor(page)),
        pageSize: Math.min(100, Math.max(1, Math.floor(pageSize))),
    };
}

function paginate<T>(items: T[], page = 1, pageSize = 20) {
    const normalized = normalizePage(page, pageSize);
    const start = (normalized.page - 1) * normalized.pageSize;
    const total = items.length;
    const pageCount = total === 0 ? 0 : Math.ceil(total / normalized.pageSize);
    return {
        items: items.slice(start, start + normalized.pageSize),
        ...normalized,
        total,
        pageCount,
        hasMore: normalized.page < pageCount,
    };
}

function requireValidNodeIndex(raw: unknown): TimelineNodeRecord[] {
    if (!isTimelineNodeRecordPayloadValid(raw)) {
        throw new Error('Document timeline index is invalid; refusing to modify it.');
    }
    return parseTimelineNodeRecords(raw);
}

async function readDocumentNodes(client: SiYuanClient, documentId: string): Promise<TimelineNodeRecord[]> {
    const attrs = await blockApi.getBlockAttrs(client, documentId);
    return requireValidNodeIndex(attrs?.[TIMELINE_NODE_ATTR_KEY]);
}

async function writeDocumentNodes(client: SiYuanClient, documentId: string, nodes: TimelineNodeRecord[]): Promise<void> {
    await blockApi.setBlockAttrs(
        client,
        documentId,
        { [TIMELINE_NODE_ATTR_KEY]: serializeTimelineNodeRecords(nodes.filter((node) => node.scope === 'document')) },
    );
}

async function createAndLocateSnapshot(client: SiYuanClient, name: string, documentNonce?: string, locateOnly = false, uniqueMemo = false): Promise<TimelineSnapshot> {
    // 文档恢复点按唯一备注回读，成功时不必枚举仓库历史。
    const memo = documentNonce ? `${name} [${documentNonce}]` : name;
    const before = documentNonce || uniqueMemo ? undefined : await repoApi.getRepoSnapshots(client, 1);
    const beforeIds = new Set((before?.snapshots ?? []).map((snapshot) => snapshot.id));
    let transportError: WriteOutcomeUnknownError | undefined;
    const result = locateOnly ? null : await repoApi.createSnapshot(client, memo, documentNonce ? 45_000 : undefined).catch(error => {
        if (!documentNonce || !(error instanceof WriteOutcomeUnknownError)) throw error;
        transportError = error;
        return null;
    });
    if (typeof result?.id === 'string' && result.id) return { id: result.id, memo };
    const after = await repoApi.getRepoSnapshots(client, 1).catch(error => { throw transportError ?? error; });
    const ordered = sortSnapshotsNewestFirst(after.snapshots ?? []);
    const matches = ordered.filter((snapshot) => snapshot.id && !beforeIds.has(snapshot.id) && snapshot.memo === memo);
    const [created] = matches;
    if (matches.length !== 1 || !created?.id) {
        if (transportError) throw transportError;
        throw new Error('内核未返回快照 ID，无法按备注确定新快照。请先在时间线检查，再决定是否重试。');
    }
    return created;
}

async function resolveTaggedNode(
    client: SiYuanClient,
    tag: string,
    documentId?: string,
): Promise<{ snapshot: TimelineSnapshot; node: TimelineNodeRecord }> {
    if (!tag.startsWith(TIMELINE_TAG_PREFIX)) {
        throw new Error('The tag is not a Sisyphus timeline node.');
    }
    const id = await repoApi.readRepoTagId(client, tag);
    const snapshot = id ? { id, tag } : undefined;
    if (!snapshot?.id) throw new Error(`Timeline node not found for tag "${tag}".`);

    const global = isGlobalTimelineTag(tag);
    const tagDocumentId = extractTimelineDocumentId(tag);
    if (!global && !tagDocumentId) {
        throw new Error('Legacy timeline tags are managed from the timeline UI and are not supported by this tool.');
    }
    if (!global && (!documentId || documentId !== tagDocumentId)) {
        throw new Error(`Document timeline tag belongs to ${tagDocumentId}; pass that documentId explicitly.`);
    }
    const node: TimelineNodeRecord = {
        name: tag, created: Date.now(), snapshotId: snapshot.id, tag, scope: global ? 'global' : 'document',
    };
    return { snapshot, node };
}

export async function listTimelineNodes(
    client: SiYuanClient,
    options: { scope: TimelineListScope; documentId?: string; page?: number; pageSize?: number; reconcileTags?: boolean },
): Promise<TimelineNodePage> {
    const useDocumentIndex = options.scope === 'document' && !options.reconcileTags;
    let reconciliation: TimelineNodePage['reconciliation'];
    const tagged = useDocumentIndex ? [] : (await scopedTimelineTags(
        () => client.requestRead('/api/file/readDir', { path: '/repo/refs/tags' }),
        async path => (await client.readFileBinaryLimited(path, 8 * 1024 * 1024)).content,
        () => repoApi.getRepoTagSnapshots(client),
        options.scope === 'global' ? undefined : options.documentId,
    ).catch(error => {
        if (options.scope !== 'document' || !/Request timeout after \d+ms$/u.test(errorMessage(error))) throw error;
        reconciliation = 'timed_out';
        return { snapshots: [] };
    })).snapshots ?? [];
    let nodes: TimelineNodeRecord[];
    if (options.scope === 'global') {
        nodes = reconcileDocumentTimelineNodes('', [], tagged).globalNodes;
    } else {
        if (!options.documentId) throw new Error('documentId is required for document or all scope.');
        const attrNodes = await readDocumentNodes(client, options.documentId);
        const reconciled = reconcileDocumentTimelineNodes(options.documentId, attrNodes, tagged);
        nodes = options.scope === 'document'
            ? reconciled.documentNodes
            : [...reconciled.documentNodes, ...reconciled.globalNodes];
    }
    const page = paginate(sortTimelineNodesNewestFirst(nodes), options.page ?? 1, options.pageSize ?? 50);
    return {
        nodes: page.items,
        page: page.page,
        pageSize: page.pageSize,
        total: page.total,
        pageCount: page.pageCount,
        hasMore: page.hasMore,
        coverage: useDocumentIndex || reconciliation ? 'document_index' : 'repo_tags',
        ...(reconciliation && { reconciliation }),
    };
}

export async function createTimelineNode(
    client: SiYuanClient,
    options: { name: string; scope: TimelineNodeScope; documentId?: string; uniqueRequestTag?: boolean },
    journal?: TimelineJournal,
): Promise<TimelineNodeCreateResult> {
    const name = options.name.trim();
    if (!name) throw new Error('Timeline node name must not be empty.');
    if (options.scope === 'document') {
        if (!options.documentId) throw new Error('documentId is required for document scope.');
        const result = await createDocumentTimelineNodes(client, name, [options.documentId], journal);
        const verified = result.nodes[0];
        const failure = result.partialFailure?.[0];
        return { node: verified?.node ?? null, documentId: options.documentId,
            ...(failure ? { partialFailure: failure, snapshotId: result.snapshotId } : {}) };
    }

    // 自动恢复点由请求编号唯一命名，无需扫描其他标签。碰撞时停止，不覆盖旧标签。
    const tag = createGlobalTimelineTagName(name, options.uniqueRequestTag ? [] : await repoApi.repoTagNames(client));
    if (options.uniqueRequestTag && await repoApi.readRepoTagId(client, tag)) throw new Error('恢复标签已存在，请核对原请求。');
    const snapshot = await createAndLocateSnapshot(client, name, undefined, false, options.uniqueRequestTag);
    try {
        await repoApi.tagSnapshot(client, snapshot.id, tag);
    } catch (error) {
        if (!(error instanceof WriteOutcomeUnknownError)) throw error;
    }
    if (await repoApi.readRepoTagId(client, tag) !== snapshot.id) {
        throw new Error(`无法确认快照 ${snapshot.id} 的时间线标签 ${tag}。请先回读时间线。`);
    }

    const node: TimelineNodeRecord = {
        name,
        created: Date.now(),
        snapshotId: snapshot.id,
        tag,
        scope: options.scope,
    };
    return { node };
}

export async function createDocumentTimelineNodes(
    client: SiYuanClient,
    name: string,
    documentIds: string[],
    journal?: TimelineJournal,
): Promise<DocumentTimelineCreateResult> {
    const readAttrs = () => client.requestRead<Record<string, Record<string, string>>>('/api/attr/batchGetBlockAttrs', { ids: documentIds }, { timeoutMs: 15_000 });
    const attrs = await readAttrs();
    for (const id of documentIds) {
        if (!attrs?.[id]) throw new Error(`无法核对文档 ${id} 的时间线属性。`);
        requireValidNodeIndex(attrs[id][TIMELINE_NODE_ATTR_KEY]);
    }
    // 快照调用前先保存唯一备注。若响应丢失，续接只按备注找回，绝不补发创建请求。
    const progress: TimelineProgress = journal?.resume ? { ...journal.resume } : {
        nonce: randomUUID(), created: Date.now(), taggedIds: [], verifiedIds: [], lastConfirmedStage: 'documents_checked',
    };
    async function save(stage: TimelineProgress['lastConfirmedStage']) {
        progress.lastConfirmedStage = stage;
        await journal?.save({ ...progress });
    }
    const { nonce, created } = progress;
    if (!journal?.resume) await save('documents_checked');
    const snapshot = progress.snapshotId ? { id: progress.snapshotId }
        : await createAndLocateSnapshot(client, name, nonce, Boolean(journal?.resume));
    if (!progress.snapshotId) {
        progress.snapshotId = snapshot.id;
        await save('snapshot_created');
    }
    const candidates = documentIds.map(documentId => {
        const tag = `${createTimelineTagName(name, documentId)}--${nonce}`;
        const node: TimelineNodeRecord = { name, created, snapshotId: snapshot.id, tag, scope: 'document' };
        return { documentId, node };
    });
    const tagFailures = new Map<string, string>();
    if (journal?.resume) {
        // 先核清上一次中断时可能已写入的标签，避免重打或覆盖其他快照。
        const existing = new Set(await repoApi.repoTagNames(client));
        for (const { documentId, node } of candidates) {
            if (!existing.has(node.tag)) {
                if (progress.taggedIds.includes(documentId)) throw new Error('已登记的恢复标签丢失，停止续接。');
                continue;
            }
            const id = await repoApi.readRepoTagId(client, node.tag);
            if (id !== snapshot.id) throw new Error('恢复标签已指向其他快照，停止续接。');
            if (id && !progress.taggedIds.includes(documentId)) progress.taggedIds = [...progress.taggedIds, documentId];
        }
    }
    for (const { documentId, node } of candidates) {
        if (progress.taggedIds.includes(documentId)) continue;
        try {
            await repoApi.tagSnapshot(client, snapshot.id, node.tag);
        } catch (error) {
            tagFailures.set(documentId, errorMessage(error));
            continue;
        }
        progress.taggedIds = [...progress.taggedIds, documentId];
        await save('tagging');
    }
    if (tagFailures.size) {
        // 标签响应若超时，先查实际状态，避免把已存在的标签当作失败。
        for (const { documentId, node } of candidates) {
            if (tagFailures.has(documentId) && await repoApi.readRepoTagId(client, node.tag).catch(() => undefined) === snapshot.id) {
                tagFailures.delete(documentId);
            }
        }
    }
    const nodes = candidates.filter(({ documentId }) => !tagFailures.has(documentId));
    progress.taggedIds = nodes.map(item => item.documentId);
    await save(tagFailures.size ? 'tagging' : 'tags_written');
    const partialFailure: TimelineNodeCreateFailure[] = candidates.flatMap(({ documentId, node }) => {
        const message = tagFailures.get(documentId);
        return message ? [{ documentId, tag: node.tag, stage: 'tag', message, recoverableFromTag: false }] : [];
    });
    if (nodes.length) {
        let indexError = '文档时间线索引回读未发现本次节点。';
        let indicesWritten = false;
        try {
            const latestAttrs = await readAttrs();
            const blockAttrs = nodes.flatMap(({ documentId, node }) => {
                if (!latestAttrs?.[documentId]) throw new Error(`无法核对文档 ${documentId} 的时间线属性。`);
                const current = requireValidNodeIndex(latestAttrs[documentId][TIMELINE_NODE_ATTR_KEY]);
                const existing = current.find(item => item.tag === node.tag);
                if (existing && existing.snapshotId !== node.snapshotId) throw new Error('时间线索引已有同名异源标签，停止写入。');
                return existing ? [] : [{ id: documentId, attrs: { [TIMELINE_NODE_ATTR_KEY]: serializeTimelineNodeRecords([...current, node]) } }];
            });
            if (blockAttrs.length) await client.requestWrite('/api/attr/batchSetBlockAttrs', { blockAttrs }, { timeoutMs: 15_000 });
            indicesWritten = true;
        } catch (error) {
            indexError = errorMessage(error);
        }
        if (indicesWritten) await save('indices_written');
        const attrs = await readAttrs().catch(error => { indexError = errorMessage(error); return undefined; });

        for (const { documentId, node } of nodes) {
            if (!parseTimelineNodeRecords(attrs?.[documentId]?.[TIMELINE_NODE_ATTR_KEY])
                .some(item => item.tag === node.tag && item.snapshotId === snapshot.id && item.scope === 'document')) {
                partialFailure.push({ documentId, tag: node.tag, stage: 'document_index', message: indexError, recoverableFromTag: true });
            }
        }
    }
    progress.verifiedIds = progress.taggedIds.filter(id => !partialFailure.some(failure => failure.documentId === id));
    await save(partialFailure.length ? 'readback_partial' : 'readback');
    return { snapshotId: snapshot.id, nodes, ...(partialFailure.length ? { partialFailure } : {}) };
}

export async function deleteTimelineNode(
    client: SiYuanClient,
    options: { tag: string; documentId?: string },
): Promise<{ success: true; tag: string; snapshotId: string; scope: TimelineNodeScope; snapshotRetained: true }> {
    const { node } = await resolveTaggedNode(client, options.tag, options.documentId);
    let previousNodes: TimelineNodeRecord[] | undefined;
    if (node.scope === 'document') {
        previousNodes = await readDocumentNodes(client, options.documentId!);
        await writeDocumentNodes(
            client,
            options.documentId!,
            previousNodes.filter((item) => item.tag !== options.tag),
        );
    }
    try {
        await repoApi.removeRepoTagSnapshot(client, options.tag);
    } catch (error) {
        if (previousNodes) {
            try {
                await writeDocumentNodes(client, options.documentId!, previousNodes);
            } catch {
                // The document-scoped tag remains and can repair the index later.
            }
        }
        throw error;
    }
    return {
        success: true,
        tag: options.tag,
        snapshotId: node.snapshotId,
        scope: node.scope,
        snapshotRetained: true,
    };
}

async function readTaggedDocumentManifest(client: SiYuanClient, tag: string, documentId: string) {
    // 文档上的节点索引只是定位线索，仍用内核的快照标签复核。
    if (extractTimelineDocumentId(tag) === documentId) {
        const attrs = await blockApi.getBlockAttrs(client, documentId);
        const node = parseTimelineNodeRecords(attrs?.[TIMELINE_NODE_ATTR_KEY])
            .find((candidate) => candidate.scope === 'document' && candidate.tag === tag);
        if (node && /^[0-9a-f]{40}$/u.test(node.snapshotId)) {
            const manifest = await repoApi.getRepoSnapshotManifest(client, node.snapshotId);
            const snapshot = manifest.snapshots?.find((candidate) => candidate.id === node.snapshotId && candidate.tags?.includes(tag));
            if (snapshot) return { snapshot, node };
        }
    }
    const { snapshot: tagged, node } = await resolveTaggedNode(client, tag, documentId);
    const manifest = await repoApi.getRepoSnapshotManifest(client, tagged.id);
    const snapshot = manifest.snapshots?.find(candidate => candidate.id === tagged.id);
    if (snapshot) {
        const nonce = getDocumentTimelineTagNonce(tag);
        const suffix = nonce ? ` [${nonce}]` : undefined;
        node.name = (suffix && snapshot.memo?.endsWith(suffix) ? snapshot.memo.slice(0, -suffix.length) : snapshot.memo) || tag;
        if (typeof snapshot.created === 'number') node.created = snapshot.created;
    }
    return { snapshot, node };
}

function findTaggedDocumentFile(
    snapshot: repoApi.RepoSnapshot | undefined,
    documentId: string,
    canReadHistoricalNotebook?: (id: string) => boolean,
) {
    if (!snapshot || (!Array.isArray(snapshot.files) && snapshot.count !== 0)) {
        throw new Error('内核没有返回指定标签的快照文件清单，无法核对文档。可使用 compare_recent 比较近期文档历史。');
    }
    const matches = (snapshot.files ?? []).filter((file) => file.path?.split('/').at(-1) === `${documentId}.sy`);
    if (matches.length > 1) throw new Error('指定快照有多个同 ID 的文档文件，无法确定比较基线。');
    const [file] = matches;
    if (file && canReadHistoricalNotebook) {
        const notebook = file.path?.replace(/^\//, '').split('/')[0];
        if (!notebook || !/^\d{14}-[a-z0-9]{7}$/u.test(notebook) || !canReadHistoricalNotebook(notebook)) {
            throw Object.assign(new Error('该文档在历史快照中的笔记本不可读。'), { code: 'permission_denied' });
        }
    }
    return file;
}

function publicBlock(block: SnapshotBlock | undefined): TimelineComparisonBlock | undefined {
    if (!block) return undefined;
    return {
        ...(block.id ? { id: block.id } : {}),
        ...(block.parentID ? { parentID: block.parentID } : {}),
        ...(block.rootID ? { rootID: block.rootID } : {}),
        ...(block.type ? { type: block.type } : {}),
        ...(block.subtype ? { subtype: block.subtype } : {}),
        markdown: block.markdown || block.text,
        order: block.order,
        depth: block.depth,
    };
}

function publicChange(entry: BlockDiffEntry): TimelineComparisonChange {
    return {
        changeKey: entry.key,
        status: entry.status,
        ...(entry.oldBlock ? { old: publicBlock(entry.oldBlock) } : {}),
        ...(entry.newBlock ? { current: publicBlock(entry.newBlock) } : {}),
        rollbackable: entry.canAcceptBlock,
        ...(entry.acceptReason ? { reason: entry.acceptReason } : {}),
    };
}

async function compareTimelineNodeInternal(
    client: SiYuanClient,
    options: {
        documentId: string;
        tag: string;
        page?: number;
        pageSize?: number;
        includeUnchanged?: boolean;
        deletedDocument?: boolean;
        canReadHistoricalNotebook?: (id: string) => boolean;
    },
): Promise<InternalTimelineComparison> {
    const { snapshot, node } = await readTaggedDocumentManifest(client, options.tag, options.documentId);
    const oldFile = findTaggedDocumentFile(snapshot, options.documentId, options.canReadHistoricalNotebook);
    const oldFileId = getSnapshotFileId(oldFile);
    if (oldFile && !oldFileId) throw new Error('指定快照的文档文件缺少可读标识。');
    if (options.deletedDocument && (!oldFileId || !options.canReadHistoricalNotebook || node.scope !== 'global')) {
        throw new Error('未在该恢复点中找到有权读取的已删除文档。');
    }
    const [historical, current] = await Promise.all([
        oldFileId ? repoApi.openRepoSnapshotFile(client, oldFileId) : Promise.resolve(undefined),
        options.deletedDocument ? Promise.resolve({ dom: '' }) : blockApi.getBlockDOM(client, options.documentId),
    ]);
    if (typeof current?.dom !== 'string' || (oldFileId && typeof historical?.content !== 'string')) {
        throw new Error('无法读取完整的文档比较内容。');
    }
    if (options.deletedDocument && await blockApi.checkBlockExist(client, options.documentId) !== false) {
        throw new Error('文档在比较期间恢复，请重新发起比较以核对当前读取权限。');
    }
    const diff = diffSnapshotBlocks(historical?.content ?? '', current.dom);
    const allEntries = options.deletedDocument ? diff.map(entry => ({
        ...entry, canAcceptBlock: false, acceptReason: '当前文档已删除，不能逐块还原。',
    })) : diff;
    const visibleEntries = options.includeUnchanged ? allEntries : allEntries.filter((entry) => entry.status !== 'unchanged');
    const page = paginate(visibleEntries, options.page ?? 1, options.pageSize ?? 20);
    const lineStats = getBlockDiffLineStats(allEntries);
    const changed = allEntries.filter((entry) => entry.status !== 'unchanged');
    return {
        node,
        documentId: options.documentId,
        baselineDocumentFound: Boolean(oldFile),
        currentSnapshotId: null,
        currentSource: options.deletedDocument ? 'deleted_document' : 'live_document',
        noChanges: changed.length === 0,
        stats: {
            addedLines: lineStats.added,
            removedLines: lineStats.removed,
            changedBlocks: changed.length,
            rollbackableBlocks: changed.filter((entry) => entry.canAcceptBlock).length,
        },
        changes: page.items.map(publicChange),
        page: page.page,
        pageSize: page.pageSize,
        total: page.total,
        pageCount: page.pageCount,
        hasMore: page.hasMore,
        oldFile,
        oldFileId,
        allEntries,
    };
}

export async function compareTimelineNode(
    client: SiYuanClient,
    options: {
        documentId: string;
        tag: string;
        page?: number;
        pageSize?: number;
        includeUnchanged?: boolean;
        deletedDocument?: boolean;
        canReadHistoricalNotebook?: (id: string) => boolean;
    },
): Promise<TimelineComparisonResult> {
    const result = await compareTimelineNodeInternal(client, options);
    const { oldFile: _oldFile, oldFileId: _oldFileId, allEntries: _allEntries, ...publicResult } = result;
    return publicResult;
}

export async function rollbackTimelineDocument(
    client: SiYuanClient,
    options: { documentId: string; tag: string },
): Promise<{ success: true; documentId: string; tag: string; snapshotFileId: string }> {
    const comparison = await compareTimelineNodeInternal(client, options);
    if (!comparison.oldFileId) {
        throw new Error('This node has no historical document file that can be restored.');
    }
    if (comparison.noChanges) throw new Error('The document already matches this timeline node.');
    await repoApi.rollbackRepoSnapshotFile(client, comparison.oldFileId);
    return {
        success: true,
        documentId: options.documentId,
        tag: options.tag,
        snapshotFileId: comparison.oldFileId,
    };
}

export async function rollbackTimelineBlock(
    client: SiYuanClient,
    options: { documentId: string; tag: string; changeKey: string },
): Promise<{ success: true; documentId: string; tag: string; changeKey: string; status: BlockDiffEntry['status'] }> {
    const comparison = await compareTimelineNodeInternal(client, options);
    const entry = comparison.allEntries.find((item) => item.key === options.changeKey && item.status !== 'unchanged');
    if (!entry) throw new Error('The changeKey no longer matches the current document state; run compare_node again.');
    if (!entry.canAcceptBlock) throw new Error(entry.acceptReason || 'This block cannot be restored safely.');

    if (entry.status === 'modified' && entry.newBlock?.id && entry.oldBlock) {
        const payload = getUpdateBlockPayload(entry);
        await blockApi.updateBlock(client, payload.dataType, payload.data, entry.newBlock.id);
    } else if (entry.status === 'added' && entry.newBlock?.id) {
        await blockApi.deleteBlock(client, entry.newBlock.id);
    } else if (entry.status === 'removed' && entry.oldBlock) {
        const plan = getRestoreInsertPlan(entry, comparison.allEntries, {
            documentId: options.documentId,
            oldFile: comparison.oldFile,
        });
        if (plan.parentIDs.length === 0) throw new Error('No safe insertion position could be resolved for the removed block.');
        const payload = getRestoreBlockPayload(entry);
        let lastError: unknown;
        let restored = false;
        for (const parentID of plan.parentIDs) {
            try {
                await blockApi.insertBlock(client, {
                    dataType: payload.dataType,
                    data: payload.data,
                    parentID,
                    ...(plan.nextID ? { nextID: plan.nextID } : {}),
                    ...(!plan.nextID && plan.previousID ? { previousID: plan.previousID } : {}),
                });
                restored = true;
                break;
            } catch (error) {
                lastError = error;
            }
        }
        if (!restored) throw lastError ?? new Error('Failed to restore the removed block.');
    } else {
        throw new Error('The selected block change cannot be restored safely.');
    }

    return {
        success: true,
        documentId: options.documentId,
        tag: options.tag,
        changeKey: options.changeKey,
        status: entry.status,
    };
}
