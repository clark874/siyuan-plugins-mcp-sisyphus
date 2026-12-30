import { readLiveBlockAttrs } from '../../core/live-attributes';
import type { SiYuanClient } from '../../api/client';
import * as blockApi from '../../api/block';
import * as searchApi from '../../api/search';
import { loadToolConfigFromApiFileWithStatus, type CategoryToolConfig, type ProjectAction } from '../../core/config';
import { getVersion } from '../../api/system';
import { hashWriteState, VERIFIED_WRITE_STATE_HASH } from '../../core/write-safety-hash';
import { KNOWLEDGE_PROTOCOL, readKnowledgeUpdateLedger } from '../../core/knowledge-update';
import { readKnowledgeRelations } from '../../core/knowledge-relations';
import { auditIntegrity, AuditIntegritySchema } from './integrity';
import { RecordReviewSchema, progressKey } from './proof-review';
import { validateBlockAttributeMutation } from '../../core/attribute-governance';
import { paperManifest, PaperManifestSchema, planResearchReview } from './paper-manifest';
import { CompileMilestoneSchema } from './milestone';
import { discoverProjectKnowledgeCatalogs } from './knowledge-catalog';
import { executeMindmapPlan, isMissingMindmapRoot, readMindmapPlan, ProjectMindmapBlockedError, MINDMAP_ROOT_ATTR, MINDMAP_AUTO_ATTR } from './mindmap';
import { advanceProjectProjection, archiveProjectProgress, readWorkingProjection } from './progress-write';
import { workflowRecommendation } from '../../core/playbooks';
import {
    listProjectSources,
    matchProjectSourceByCwd,
    readProjectSource,
    readProjectSourceState,
    resolveProjectSource,
    type ProjectManifestEntry,
    type ProjectSourceRecord,
} from '../../core/project-sources';
import {
    listProjectProvenanceSessions,
    readProvenanceEventReferences,
    validateLocalAgentSession,
} from '../../core/provenance';
import type { PermissionManager } from '../../core/permissions';
import { PROJECT_PROGRESS_VERSION_PATTERN, ProjectActionSchema, ProjectAdvanceProjectionSchema, ProjectArchiveProgressSchema, ProjectSnapshotSchema, ProjectSyncMindmapSchema, type ProjectMindmapDisplay } from '../../core/types';
import { ensurePermissionForDocumentId, escapeSqlString } from '../internal/context';
import { defineTool } from '../internal/define-tool';
import { isMissingBlockError } from '../internal/errorTranslation';
import { createJsonResult, createZodActionVariant, type ActionVariant, type ToolResult } from '../internal/shared';
import { applyUiRefresh } from '../internal/ui-refresh';
import { createSemanticError } from '../internal/validation';

export const PROJECT_TOOL_NAME = 'project';
export { readProjectProjectionWriteState, readProjectArchiveWriteState } from './progress-write';

async function requireMindmapKernel(client: SiYuanClient, display?: ProjectMindmapDisplay): Promise<void> {
    const version = await getVersion(client);
    const match = /^(\d+)\.(\d+)\.(\d+)(?:$|[-+])/.exec(version);
    const minimumPatch = display ? 8 : 6;
    if (!match || Number(match[1]) < 3 || (Number(match[1]) === 3 && (Number(match[2]) < 8 || (Number(match[2]) === 8 && Number(match[3]) < minimumPatch)))) {
        throw new Error(`项目原生思维导图${display ? '显示配置' : ''}需要思源 3.8.${minimumPatch} 或更新版本；未执行写入。`);
    }
}

async function projectMindmapPlan(client: SiYuanClient, permMgr: PermissionManager, projectId: string, display?: ProjectMindmapDisplay, allowStaleWorkstreams?: string[], rebindIfMissing = false) {
    await requireMindmapKernel(client, display);
    const snapshot = await buildSnapshot(client, permMgr, { action: 'snapshot', projectId, validateSessions: false });
    return readMindmapPlan(client, permMgr, snapshot, display, allowStaleWorkstreams, rebindIfMissing);
}

export async function readProjectMindmapWriteState(client: SiYuanClient, permMgr: PermissionManager, args: Record<string, unknown>) {
    const parsed = ProjectSyncMindmapSchema.parse(args);
    const plan = await projectMindmapPlan(client, permMgr, parsed.projectId, parsed.display, parsed.allowStaleWorkstreams, parsed.rebindIfMissing);
    return { hash: hashWriteState(plan), targetIds: [plan.pageId, ...(plan.previous ? [plan.previous.rootId] : [])],
        summary: { projectId: parsed.projectId, nodeCount: plan.desired.length, existingRootId: plan.previous?.rootId || null, staleWorkstreams: plan.staleWorkstreams ?? [],
            nodes: plan.desired.map(({ key, parent, label }) => ({ key, parent, label })),
            ...(plan.replacedMissingRootId ? { replacedMissingRootId: plan.replacedMissingRootId } : {}) } };
}

/** 在外层严格写入的串行区内运行；内部不递归申请同一个写锁。 */
export async function syncEnabledProjectMindmaps(client: SiYuanClient, permMgr: PermissionManager, projectIds: string[]) {
    const ids = [...new Set(projectIds)];
    if (ids.length === 0) return [];
    const loaded = await loadToolConfigFromApiFileWithStatus(client);
    if (!loaded.ok) return ids.map((projectId) => ({ projectId, status: 'pending', message: '无法读取工具配置，未同步导图。' }));
    if (!loaded.config.project.enabled || loaded.config.project.actions.sync_mindmap !== true) return [];
    // 批次进行中只读账本。需要生成写后快照时才刷新索引，多项目共用一次。
    let indexReady: Promise<unknown> | undefined;
    const results = [];
    for (const projectId of ids) {
        try {
            const record = (await readProjectSourceState(client, projectId)).record;
            if (record?.hubBlockId) {
                const update = await readKnowledgeUpdateLedger(client, record.hubBlockId, projectId);
                if (update.status === 'pending' || update.status === 'invalid') {
                    results.push({ projectId, status: 'pending', message: '知识更新批次尚未完成验收，导图将在收尾后同步。' });
                    continue;
                }
            }
            indexReady ??= client.requestWrite('/api/sqlite/flushTransaction', {}).catch(() => {
                throw new Error('项目索引刷新失败，未同步导图。');
            });
            await indexReady;
            const snapshot = await buildSnapshot(client, permMgr, { action: 'snapshot', projectId, validateSessions: false });
            if (!('mindmap' in snapshot) || !snapshot.mindmap?.rootId || snapshot.mindmap.autoSync !== true) continue;
            await requireMindmapKernel(client);
            const plan = await readMindmapPlan(client, permMgr, snapshot);
            const synced = await executeMindmapPlan(client, plan, true);
            if (synced.status !== 'unchanged') {
                await readMindmapPlan(client, permMgr, snapshot);
                await applyUiRefresh(client, createJsonResult(synced), [{ type: 'reloadProtyle', id: plan.pageId }]);
            }
            results.push(synced);
        } catch (error) {
            results.push({ projectId, status: 'pending', message: error instanceof Error ? error.message : String(error),
                ...(error instanceof ProjectMindmapBlockedError ? { blockingDiagnostics: error.blockingDiagnostics } : {}) });
        }
    }
    return results;
}

type BlockRow = {
    id: string;
    box?: string;
    root_id?: string;
    parent_id?: string;
    content?: string;
    created?: string;
    updated?: string;
    hpath?: string;
    type?: string;
    subtype?: string;
    sort?: number;
};

type SnapshotDiagnostic = {
    code: string;
    severity: 'info' | 'warning' | 'error';
    status: 'ok' | 'historical_repairable' | 'invalid' | 'missing' | 'stale';
    message: string;
    blockId?: string;
    workstream?: string;
    declaredVersion?: string;
    checkoutVersion?: string;
    missingBlockIds?: string[];
    missingBlocks?: MissingSnapshotBlock[];
};

type MissingSnapshotBlock = { blockId: string; source: string; referencedBy?: string[] };

const PROJECT_VERSION_FIELDS = {
    code: '代码版本',
    published: '发布版本',
    installed: '磁盘安装版本',
    runtime: '运行版本',
} as const;

function normalizedProjectVersion(value: unknown): string | undefined {
    if (typeof value !== 'string') return;
    return PROJECT_PROGRESS_VERSION_PATTERN.exec(value.trim())?.[1];
}

/** 仅对可可靠排序的正式版本判断滞后；预发布版本保留不同版本提示。 */
function isStableVersionAhead(checkout: string, declared: string): boolean {
    const stableVersion = /^\d+\.\d+\.\d+(?:\+[0-9A-Za-z.-]+)?$/u;
    if (!stableVersion.test(checkout) || !stableVersion.test(declared)) return false;
    const current = checkout.split(/[.+]/u, 3).map(Number);
    const recorded = declared.split(/[.+]/u, 3).map(Number);
    if (![...current, ...recorded].every(Number.isSafeInteger)) return false;
    const firstDifference = current.findIndex((value, index) => value !== recorded[index]);
    return firstDifference >= 0 && current[firstDifference] > recorded[firstDifference];
}

async function readSourceFreshness(
    client: SiYuanClient,
    record: ProjectSourceRecord,
    projections: Array<{ id: string; root_id?: string; role?: string; attributes: Record<string, string> }>,
    progressPageId: string | undefined,
    diagnostics: SnapshotDiagnostic[],
    allowSourceProbe: boolean,
) {
    const stateRows = projections.filter(item => item.role === 'project-state');
    const profileRows = projections.filter(item => item.role === 'project-profile' && item.root_id === progressPageId && item.id !== progressPageId);
    const state = progressPageId !== undefined && stateRows.length === 1
        && stateRows[0].root_id === progressPageId && stateRows[0].id !== progressPageId ? stateRows[0] : undefined;
    const profile = progressPageId && profileRows.length === 1 ? profileRows[0] : undefined;
    type VersionField = keyof typeof PROJECT_VERSION_FIELDS;
    type VersionDeclaration = { version: string; blockId: string; source: 'project_state' | 'legacy_project_profile' };
    const declared: Partial<Record<VersionField, VersionDeclaration>> = {};
    const legacyVersionDeclarations: Partial<Record<VersionField, VersionDeclaration & { disposition: 'fallback' | 'superseded' }>> = {};
    for (const kind of Object.keys(PROJECT_VERSION_FIELDS) as Array<keyof typeof PROJECT_VERSION_FIELDS>) {
        const key = `custom-progress-${kind}-version`;
        const currentVersion = normalizedProjectVersion(state?.attributes[key]);
        if (currentVersion && state) {
            declared[kind] = { version: currentVersion, blockId: state.id, source: 'project_state' };
        }
        const legacyVersion = normalizedProjectVersion(profile?.attributes[key]);
        if (legacyVersion && profile && legacyVersion !== currentVersion && (state || stateRows.length === 0)) {
            const entry = { version: legacyVersion, blockId: profile.id, source: 'legacy_project_profile' as const };
            legacyVersionDeclarations[kind] = { ...entry, disposition: currentVersion ? 'superseded' : 'fallback' };
            if (!currentVersion) declared[kind] = entry;
        }
    }
    const declarationReport = { declared, ...(state && { versionAuthorityBlockId: state.id }),
        ...(Object.keys(legacyVersionDeclarations).length > 0 && { legacyVersionDeclarations }) };

    const relativePath = 'package.json';
    if (!allowSourceProbe || record.sourceKind !== 'git' || !record.manifest?.entries.some((entry) => entry.relativePath === relativePath)) {
        return Object.keys(declared).length ? declarationReport : undefined;
    }
    const source = await readProjectSource(client, { projectId: record.projectId, relativePath, limit: 20_000 })
        .catch(() => undefined);
    let version: string | undefined;
    if (source?.contentRead && !source.truncated && typeof source.content === 'string') {
        try { version = normalizedProjectVersion(JSON.parse(source.content)?.version); } catch { /* 无法确认完整的版本字段。 */ }
    }
    const checkout = {
        relativePath,
        status: version ? 'read' : 'unavailable',
        version,
        currentRevision: source?.currentRevision,
        manifestRevision: source?.manifestRevision,
        revisionVerified: source?.revisionVerified === true,
    };
    if (!version && declared.code) {
        diagnostics.push({ code: 'project_checkout_version_unavailable', severity: 'warning', status: 'missing', blockId: declared.code.blockId,
            message: '无法从绑定工作树完整读取 package.json 的版本，请核对登记的来源和清单。' });
    }
    if (version && !checkout.revisionVerified) {
        diagnostics.push({ code: 'project_checkout_version_unverified', severity: 'warning', status: 'stale',
            message: '绑定工作树的 package.json 已读取，但其内容未通过登记提交及清单核验。' });
    }
    if (version && declared.code && version !== declared.code.version) {
        const lagging = checkout.revisionVerified && declared.code.source === 'project_state'
            && isStableVersionAhead(version, declared.code.version);
        diagnostics.push({
            code: lagging ? 'project_version_lags_checkout' : 'project_checkout_version_mismatch',
            severity: 'warning', status: 'stale', blockId: declared.code.blockId,
            ...(lagging && { declaredVersion: declared.code.version, checkoutVersion: version }),
            message: lagging
                ? `项目状态的代码版本 ${declared.code.version} 落后于已核验的工作树版本 ${version}，请同步发布记录与项目状态。`
                : `项目声明的代码版本 ${declared.code.version} 与绑定工作树读取到的版本 ${version} 不同，请核对代码入口。`,
        });
    }
    return { ...declarationReport, checkout };
}

type SnapshotEvent = BlockRow & {
    occurredAt: string;
    recordedAt: string;
    timeBasis: 'progress' | 'provenance' | 'created_fallback';
    attributes: Record<string, string>;
};

const SNAPSHOT_ROLES = new Set([
    'project-progress-page',
    'project-profile',
    'stage-ledger',
    'artifact-index',
    'project-state',
    'workstream-state',
]);

function normalizeProjectName(value: string): string {
    return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function projectDisplayName(row: BlockRow | null, projectId: string): string {
    const parts = row?.hpath?.split('/').filter(Boolean) || [];
    const content = row?.content?.trim() || '';
    if (/^(?:00\s*)?(?:项目)?知识中枢$/u.test(content) && parts.length > 1) return parts.at(-2) || projectId;
    return content || parts.at(-1) || projectId;
}

function clip(value: string | undefined, maxLength: number): string {
    if (!value) return '';
    return value.length <= maxLength ? value : `${value.slice(0, maxLength)}…`;
}

function rowId(row: unknown): string {
    return row && typeof row === 'object' && typeof (row as Record<string, unknown>).id === 'string'
        ? (row as Record<string, string>).id
        : '';
}

function asBlockRow(row: unknown): BlockRow | null {
    const id = rowId(row);
    return id ? row as BlockRow : null;
}

function timestampValue(value?: string): number {
    if (!value) return 0;
    if (/^\d{14}$/.test(value)) {
        const parsed = new Date(
            Number(value.slice(0, 4)),
            Number(value.slice(4, 6)) - 1,
            Number(value.slice(6, 8)),
            Number(value.slice(8, 10)),
            Number(value.slice(10, 12)),
            Number(value.slice(12, 14)),
        ).getTime();
        return Number.isFinite(parsed) ? parsed : 0;
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeSnapshotEvent(row: BlockRow, attrs: Record<string, string>): SnapshotEvent {
    const progressTime = attrs['custom-progress-occurred-at'];
    const provenanceTime = attrs['custom-provenance-occurred-at'];
    return {
        ...row,
        occurredAt: progressTime || provenanceTime || row.created || '',
        recordedAt: row.created || '',
        timeBasis: progressTime ? 'progress' : provenanceTime ? 'provenance' : 'created_fallback',
        attributes: attrs,
    };
}

function compareSnapshotEvents(left: SnapshotEvent, right: SnapshotEvent): number {
    return timestampValue(right.occurredAt) - timestampValue(left.occurredAt)
        || timestampValue(right.recordedAt) - timestampValue(left.recordedAt)
        || right.id.localeCompare(left.id);
}

function eventHead(event: SnapshotEvent | undefined) {
    if (!event) return null;
    return {
        id: event.id,
        eventId: event.attributes['custom-progress-event-id'] || event.attributes['custom-provenance-event-id'] || '',
        workstream: event.attributes['custom-progress-workstream'] || '',
        kind: event.attributes['custom-progress-kind'] || '',
        occurredAt: event.occurredAt,
        recordedAt: event.recordedAt,
        timeBasis: event.timeBasis,
    };
}

function chunks<T>(values: T[], size: number): T[][] {
    const output: T[][] = [];
    for (let index = 0; index < values.length; index += size) output.push(values.slice(index, index + size));
    return output;
}

async function readSnapshotBatch<T>(client: SiYuanClient, ids: string[],
    read: (client: SiYuanClient, ids: string[]) => Promise<Record<string, T>>, onMissing: (id: string) => void,
    previous?: Record<string, T>,
): Promise<Record<string, T>> {
    const output: Record<string, T> = {};
    const pending = [...new Set(ids)].filter(id => {
        if (!previous || !Object.prototype.hasOwnProperty.call(previous, id) || previous[id] == null) return true;
        output[id] = previous[id];
        return false;
    });
    const collect = async (batch: string[]) => {
        let values: Record<string, T>;
        try {
            values = await read(client, batch);
        } catch (error) {
            if (!isMissingBlockError(error)) throw error;
            if (batch.length === 1) return onMissing(batch[0]);
            const middle = Math.floor(batch.length / 2);
            await collect(batch.slice(0, middle));
            await collect(batch.slice(middle));
            return;
        }
        Object.assign(output, values);
        for (const id of batch) {
            if (!Object.prototype.hasOwnProperty.call(values, id) && await blockApi.checkBlockExist(client, id) === false) onMissing(id);
        }
    };
    for (const batch of chunks(pending, 60)) await collect(batch);
    return output;
}

async function readSnapshotBlock<T>(id: string, read: () => Promise<T>, onMissing: (id: string) => void): Promise<T | null> {
    try {
        return await read();
    } catch (error) {
        if (!isMissingBlockError(error)) throw error;
        onMissing(id);
        return null;
    }
}

async function readableIds(
    client: SiYuanClient,
    permMgr: PermissionManager,
    ids: string[],
    onMissing: (id: string) => void,
): Promise<string[]> {
    const readable: string[] = [];
    const unique = [...new Set(ids)];
    for (let start = 0; start < unique.length; start += 60) {
        const batch = unique.slice(start, start + 60);
        const boxes = new Map<string, string>();
        if (batch.length > 1) {
            const rows = await searchApi.querySQL(client, `SELECT id, box FROM blocks WHERE id IN (${batch.map(id => `'${escapeSqlString(id)}'`).join(',')}) LIMIT 60`);
            for (const row of rows.map(asBlockRow)) if (row?.box) boxes.set(row.id, row.box);
            await permMgr.reload();
        }
        for (const id of batch) {
            const box = boxes.get(id);
            if (box) {
                if (permMgr.canRead(box)) readable.push(id);
                continue;
            }
            // 缺失、截断或未索引的块仍走原有逐块寻址和权限核验。
            const permission = await readSnapshotBlock(id, () => ensurePermissionForDocumentId(client, permMgr, id, 'read'), onMissing);
            if (permission && !permission.denied) readable.push(id);
        }
    }
    return readable;
}

async function blockRow(client: SiYuanClient, id: string): Promise<BlockRow | null> {
    const rows = await searchApi.querySQL(client, `SELECT id, root_id, content, created, updated, hpath, type FROM blocks WHERE id='${escapeSqlString(id)}' LIMIT 1`);
    return asBlockRow(rows[0]);
}

async function selectProject(
    client: SiYuanClient,
    selector: { cwd?: string; projectId?: string; projectName?: string },
): Promise<{
    status: 'matched' | 'not_found' | 'ambiguous';
    reason?: string;
    record?: ProjectSourceRecord;
    bindingStatus?: string;
    matchType?: 'exact' | 'descendant' | 'project-id' | 'project-name';
    candidates?: Array<{ projectId: string; name: string }>;
}> {
    if (selector.cwd) {
        const match = await matchProjectSourceByCwd(client, { cwd: selector.cwd });
        if (match.matched === false) {
            let candidates = match.candidates?.map((record) => ({ projectId: record.projectId, name: record.projectId }));
            if (match.reason === 'ambiguous_project_for_cwd' && candidates?.length) {
                const listed = await listProjectSources(client, { page: 1, pageSize: 100 });
                const displayNames = new Map(listed.data.map((source) => [source.projectId, source.displayName || source.projectId]));
                candidates = candidates.map((candidate) => ({ ...candidate, name: displayNames.get(candidate.projectId) || candidate.name }));
            }
            return {
                status: match.reason === 'ambiguous_project_for_cwd' ? 'ambiguous' : 'not_found',
                reason: match.reason,
                candidates,
            };
        }
        return { status: 'matched', record: match.record, bindingStatus: match.bindingStatus, matchType: match.matchType };
    }
    if (selector.projectId) {
        const state = await readProjectSourceState(client, selector.projectId);
        if (!state.record) return { status: 'not_found', reason: 'project_source_not_registered' };
        return { status: 'matched', record: state.record, bindingStatus: state.bindingStatus, matchType: 'project-id' };
    }

    const requested = normalizeProjectName(selector.projectName || '');
    const listed = await listProjectSources(client, { page: 1, pageSize: 100 });
    const matches: Array<{ record: ProjectSourceRecord; name: string; bindingStatus: string }> = [];
    for (const source of listed.data) {
        const sourceNames = [source.displayName, source.projectId].filter((item): item is string => Boolean(item));
        if (!sourceNames.some((name) => normalizeProjectName(name) === requested)) continue;
        const state = await readProjectSourceState(client, source.projectId);
        if (!state.record?.hubBlockId) continue;
        matches.push({ record: state.record, name: source.displayName || source.projectId, bindingStatus: state.bindingStatus });
    }
    if (matches.length === 0) return { status: 'not_found', reason: 'project_name_not_exactly_matched' };
    if (matches.length > 1) {
        return {
            status: 'ambiguous',
            reason: 'ambiguous_project_name',
            candidates: matches.map((item) => ({ projectId: item.record.projectId, name: item.name })),
        };
    }
    return { status: 'matched', record: matches[0].record, bindingStatus: matches[0].bindingStatus, matchType: 'project-name' };
}

function filteredAttrs(attrs: Record<string, string>): Record<string, string> {
    return Object.fromEntries(Object.entries(attrs).filter(([name]) => (
        name === 'name'
        || name === 'alias'
        || name === 'custom-verification-status'
        || name === 'custom-verification-evidence'
        || name === 'custom-atom-type'
        || name.startsWith('custom-progress-')
        || name.startsWith('custom-provenance-')
    )));
}

/** 只在对外响应层压缩，导图和诊断始终使用完整快照。 */
function summarizeSnapshot(value: Record<string, unknown>, productOffset = 0): Record<string, unknown> {
    const fields: Array<{ path: string; total: number; returned: number; kind: string }> = [];
    let changedFieldCount = 0;
    const record = (path: string, total: number, returned: number, kind: string) => {
        if (total === returned) return;
        changedFieldCount += 1;
        if (fields.length < 40) fields.push({ path, total, returned, kind });
    };
    const summarize = (item: unknown, path: string): unknown => {
        // 机器字段与审计依据不可缩写，尤其不能破坏属性中的 JSON 和修复指令。
        if (/(?:^|\.)(?:attributes|diagnostics|repairPlan|chronology)(?:\.|\[|$)/.test(path)) return item;
        if (typeof item === 'string') {
            if (!/\.(?:content|kramdown|title|formattedExcerpt)$/.test(path)) return item;
            const limit = path.endsWith('.content') ? 600 : 320;
            record(path, item.length, Math.min(item.length, limit), 'characters');
            return clip(item, limit);
        }
        if (Array.isArray(item)) {
            const limit = ['events', 'sessions', 'knowledgeProducts', 'artifacts', 'projections.workstreams', 'localProbeBaseline.tierA'].includes(path) ? 20 : item.length;
            record(path, item.length, Math.min(item.length, limit), 'items');
            const offset = path === 'knowledgeProducts' ? productOffset : 0;
            return item.slice(offset, offset + limit).map((child, index) => summarize(child, `${path}[${index}]`));
        }
        if (item && typeof item === 'object') {
            return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, summarize(child, path ? `${path}.${key}` : key)]));
        }
        return item;
    };
    const result = summarize(value, '') as Record<string, unknown>;
    const pagination = result.pagination as Record<string, Record<string, unknown>> | undefined;
    if (pagination) {
        for (const [name, page] of Object.entries(pagination)) {
            const rows = name === 'workstreams'
                ? (result.projections as { workstreams?: unknown[] } | undefined)?.workstreams
                : result[name];
            if (!Array.isArray(rows)) continue;
            page.returned = rows.length;
            if (name === 'knowledgeProducts') {
                const next = productOffset + rows.length;
                const hasMore = next < Number(page.total);
                Object.assign(page, { offset: productOffset, hasMore, complete: page.totalExact !== false && !hasMore, nextOffset: hasMore ? next : null });
                continue;
            }
            page.hasMore = page.hasMore === true || (typeof page.total === 'number' && rows.length < page.total);
            if (name !== 'diagnostics' && typeof page.limit === 'number') page.limit = Math.min(page.limit, 20);
        }
    }
    return {
        ...result,
        summary: {
            truncated: changedFieldCount > 0,
            changedFieldCount,
            fields,
            fieldsTruncated: changedFieldCount > fields.length,
            limits: { contentCharacters: 600, titleOrKramdownCharacters: 320, listItems: 20 },
            completeRead: '使用同一项目选择器及 view="full" 读取完整资料列表和属性；正文以返回块 ID 调用 block.get_kramdown，整篇资料用 document.get_doc。事件与会话仍按 eventLimit/sessionLimit 返回窗口，是否完整以 pagination/chronology 为准。',
        },
    };
}

function parseArtifactPaths(markdown: string, manifestEntries: ProjectManifestEntry[]): ProjectManifestEntry[] {
    return manifestEntries.filter((entry) => markdown.includes(entry.relativePath));
}

function declaresArtifact(markdown: string, artifactPath: string, allowSuffix = false): boolean {
    const escaped = artifactPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefix = allowSuffix ? '/' : '';
    const notation = !allowSuffix && /^(?:\/|[a-z]:\/)/i.test(artifactPath) ? '(?:file://)?' : '(?:\\./)?';
    return new RegExp(`(?:^|[${prefix}\\s\`'"(<｜|\\[])${notation}${escaped}(?=$|[\\s\`'"\\])>，。；、｜|])`, 'u').test(markdown);
}

function eventSessionKeys(attrs: Record<string, string>): string[] {
    const keys: string[] = [];
    const progressProvider = attrs['custom-progress-provider'];
    const progressSession = attrs['custom-progress-session-id'];
    if (progressProvider && progressSession) keys.push(`${progressProvider}\u0000${progressSession}`);
    const sourceProvider = attrs['custom-provenance-source-provider'];
    const sourceSession = attrs['custom-provenance-source-session'];
    if (sourceProvider && sourceSession) keys.push(`${sourceProvider}\u0000${sourceSession}`);
    const compileProvider = attrs['custom-provenance-compile-provider'];
    const compileSession = attrs['custom-provenance-compile-session'];
    if (compileProvider && compileSession) keys.push(`${compileProvider}\u0000${compileSession}`);
    return [...new Set(keys)];
}

function projectionRoleFromHeading(content: string): { role: string; workstream?: string } | null {
    const normalized = content.normalize('NFKC').trim().replace(/\s+/g, ' ');
    if (/^(?:项目概览|project profile)$/iu.test(normalized)) return { role: 'project-profile' };
    if (/^(?:阶段台账|stage ledger)$/iu.test(normalized)) return { role: 'stage-ledger' };
    if (/^(?:权威产物索引|artifact index)$/iu.test(normalized)) return { role: 'artifact-index' };
    if (/^(?:当前项目状态|project state)$/iu.test(normalized)) return { role: 'project-state' };
    const workstream = normalized.match(/^(?:工作线状态|workstream state)\s*[:：]\s*(.+)$/iu)?.[1]?.trim();
    return workstream ? { role: 'workstream-state', workstream } : null;
}

async function buildProjectionRepairPlan(
    client: SiYuanClient,
    projectId: string,
    progressPageId: string | undefined,
    projections: Array<BlockRow & { role?: string; workstream?: string; attributes: Record<string, string> }>,
    onMissing: (id: string) => void,
) {
    const misplaced = projections.filter((item) => item.type === 'h' && item.role && item.role !== 'project-progress-page');
    const presentRoles = new Set(projections.map((item) => item.role).filter(Boolean));
    const missingRequired = ['project-profile', 'stage-ledger', 'artifact-index', 'project-state']
        .some((role) => !presentRoles.has(role));
    if (!progressPageId || (misplaced.length === 0 && !missingRequired)) return null;

    const rawRows = await searchApi.querySQL(client, `SELECT id, root_id, parent_id, content, type, subtype, sort FROM blocks WHERE root_id='${escapeSqlString(progressPageId)}' ORDER BY sort ASC LIMIT 500`);
    const rows = rawRows.map(asBlockRow).filter((row): row is BlockRow => Boolean(row));
    const attrsById = await readSnapshotBatch(client, rows.map((row) => row.id), blockApi.batchGetBlockAttrs, onMissing);
    const liveRows = rows.filter(row => Object.prototype.hasOwnProperty.call(attrsById, row.id));
    const items = new Map<string, Record<string, string>>();
    const evidence: Array<{ headingId: string; targetId: string; role: string; workstream?: string }> = [];

    for (let index = 0; index < liveRows.length; index += 1) {
        const heading = liveRows[index];
        if (heading.type !== 'h') continue;
        const inferred = projectionRoleFromHeading(heading.content || '');
        const headingAttrs = attrsById[heading.id] || {};
        const existingRole = headingAttrs['custom-progress-role'];
        const role = existingRole && existingRole !== 'project-progress-page' ? existingRole : inferred?.role;
        if (!role || role === 'project-progress-page') continue;
        let target: BlockRow | undefined;
        for (const candidate of liveRows.slice(index + 1)) {
            if (candidate.parent_id !== heading.parent_id) continue;
            if (candidate.type === 'h') break;
            target = candidate;
            break;
        }
        if (!target) continue;
        const targetAttrs = attrsById[target.id] || {};
        if (targetAttrs['custom-progress-role'] === role) continue;
        const workstream = headingAttrs['custom-progress-workstream'] || inferred?.workstream;
        if (role === 'workstream-state' && !workstream) continue;

        const moved = Object.fromEntries(Object.entries(headingAttrs).filter(([name]) => name.startsWith('custom-progress-')));
        const targetPatch: Record<string, string> = {
            ...moved,
            'custom-progress-role': role,
            'custom-progress-project-id': projectId,
        };
        if (workstream) targetPatch['custom-progress-workstream'] = workstream;
        items.set(target.id, { ...(items.get(target.id) || {}), ...targetPatch });

        if (existingRole) {
            const clearPatch = Object.fromEntries(Object.keys(moved).map((name) => [name, '']));
            items.set(heading.id, { ...(items.get(heading.id) || {}), ...clearPatch });
        }
        evidence.push({ headingId: heading.id, targetId: target.id, role, ...(workstream ? { workstream } : {}) });
    }
    if (items.size === 0) return null;
    return {
        status: 'preview',
        reason: 'legacy_heading_projection_layout',
        requiresTimelineNode: true,
        action: 'block.set_attrs',
        items: [...items.entries()].map(([id, attrs]) => ({ id, attrs })),
        evidence,
    };
}

async function compactSnapshot(client: SiYuanClient, scope: {
    project: { projectId: string; name: string; hubBlockId: string; sourceKind: string; bindingStatus?: string };
    progressPageId?: string;
    overview?: BlockRow & { attributes: Record<string, string> };
    latestEvent?: SnapshotEvent;
    chronologyComplete: boolean;
    workstreamHeads: Map<string, SnapshotEvent>;
    stateWorkstreams: Set<string>;
    diagnostics: SnapshotDiagnostic[];
    matchesWorkstream: (workstream?: string) => boolean;
    sourceFreshness?: Awaited<ReturnType<typeof readSourceFreshness>>;
}) {
    const { project, progressPageId, overview, latestEvent, chronologyComplete, matchesWorkstream } = scope;
    const preview = overview?.type === 'l' ? (await readWorkingProjection(client, overview.id)).fields : {};
    const keys = ['phase', 'progress', 'nextStep', 'blockers'] as const;
    const fields = Object.fromEntries(keys.filter(key => preview[key]).map(key => [key, clip(preview[key], 88)]));
    const clippedFields = keys.filter(key => (preview[key]?.length ?? 0) > 88);
    // 用稳定块 ID 表示事件头，完整事件属性由普通快照提供。
    const head = (event: SnapshotEvent) => ({ id: event.id, occurredAt: clip(event.occurredAt, 32) });
    const selectedHeads = chronologyComplete ? [...scope.workstreamHeads].filter(([name]) => matchesWorkstream(name)) : [];
    const workstreamHeads = selectedHeads.slice(0, 12).map(([workstream, event]) => ({
        workstream, ...head(event), hasStateBlock: scope.stateWorkstreams.has(workstream),
    }));
    const diagnostics = scope.diagnostics.slice(0, 10).map(row => ({ ...row, message: clip(row.message, 64) }));
    const lastEventId = overview?.attributes['custom-progress-last-event-id'];
    const result = {
        action: 'snapshot', view: 'compact', status: progressPageId ? 'ready' : 'needs_initialization',
        project: { ...project, name: clip(project.name, 64) }, progressPageId: progressPageId ?? null,
        current: overview ? { id: overview.id, lastEventId: lastEventId && lastEventId.length <= 128 ? lastEventId : null, fields } : null,
        projectHead: chronologyComplete && latestEvent ? head(latestEvent) : null, workstreamHeads,
        diagnostics, chronologyComplete, knowledgeProtocol: KNOWLEDGE_PROTOCOL,
        ...(scope.sourceFreshness?.legacyVersionDeclarations && { legacyVersionDeclarations: scope.sourceFreshness.legacyVersionDeclarations }),
        omissions: {
            detail: '只检查投影、事件头和来源版本；完整资料、会话、关系和知识诊断用 summary 或 full。',
            workstreamHeads: 0, diagnostics: 0, clippedFields, projectNameClipped: project.name.length > 64,
            diagnosticMessagesClipped: scope.diagnostics.slice(0, 10).some(row => row.message.length > 64),
        },
    };
    // 给外层参数回显留出空间。裁剪整条记录，保留每个返回项的完整定位标识。
    while (Buffer.byteLength(JSON.stringify(result), 'utf8') > 4000 && (diagnostics.length > 0 || workstreamHeads.length > 0)) {
        if (workstreamHeads.length >= diagnostics.length) workstreamHeads.pop();
        else diagnostics.pop();
    }
    result.omissions.workstreamHeads = selectedHeads.length - workstreamHeads.length;
    result.omissions.diagnostics = scope.diagnostics.length - diagnostics.length;
    return result;
}

async function buildSnapshot(
    client: SiYuanClient,
    permMgr: PermissionManager,
    parsed: ReturnType<typeof ProjectSnapshotSchema.parse>,
    sourceProbe?: { allowed: boolean },
) {
    const selection = await selectProject(client, parsed);
    if (selection.status !== 'matched' || !selection.record) {
        return {
            status: selection.status,
            reason: selection.reason,
            candidates: selection.candidates,
            nextStep: selection.status === 'ambiguous'
                ? '从 candidates 选择正确项目，原样使用其 projectId 调用 project.snapshot。'
                : '调用 file(action="list_project_sources", query="<项目关键词>") 查找登记项，再原样使用返回的 projectId 调用 project.snapshot。hubBlockId 是文档 ID，不能作为 projectId；未登记的当前目录不代表项目缺失。',
        };
    }
    const record = selection.record;
    if (!record.hubBlockId) {
        return { status: 'needs_initialization', reason: 'project_hub_missing', project: { projectId: record.projectId } };
    }
    const missingBlocks = new Map<string, MissingSnapshotBlock>();
    const missingIds = new Set<string>();
    const markMissing = (source: string, referencedBy?: (id: string) => string[]) => (blockId: string) => {
        missingIds.add(blockId);
        missingBlocks.set(`${source}:${blockId}`, { blockId, source, ...(referencedBy ? { referencedBy: referencedBy(blockId) } : {}) });
    };
    const missingDiagnostic = (): SnapshotDiagnostic => ({ code: 'project_snapshot_blocks_missing', severity: 'warning', status: 'missing',
        message: '部分项目块已丢失，已跳过并返回其余快照。', missingBlockIds: [...missingIds].sort(),
        missingBlocks: [...missingBlocks.values()].sort((a, b) => a.blockId.localeCompare(b.blockId) || a.source.localeCompare(b.source)) });
    const hubPermission = await readSnapshotBlock(record.hubBlockId,
        () => ensurePermissionForDocumentId(client, permMgr, record.hubBlockId!, 'read'), markMissing('project_hub'));
    if (hubPermission?.denied) return { denied: hubPermission.denied };
    // 项目中枢是整包权限锚。丢失时只返回已登记的项目标识和修复诊断。
    if (!hubPermission) return { status: 'needs_initialization', reason: 'project_hub_missing', project: { projectId: record.projectId }, diagnostics: [missingDiagnostic()] };
    const hub = await blockRow(client, record.hubBlockId);
    const projectId = record.projectId;
    const escapedProjectId = escapeSqlString(projectId);
    const eventLimit = parsed.eventLimit ?? 10;
    const sessionLimit = parsed.sessionLimit ?? 20;
    const view = parsed.view ?? 'summary';
    const matchesWorkstream = (workstream?: string) => !parsed.workstreams || Boolean(workstream && parsed.workstreams.includes(workstream));

    const projectionColumns = view === 'compact' ? 'b.id, b.box, b.root_id, b.type' : 'b.id, b.root_id, b.content, b.created, b.updated, b.hpath, b.type';
    const projectionRowsRaw = await searchApi.querySQL(client, `SELECT ${projectionColumns} FROM blocks b WHERE b.id IN (SELECT p.block_id FROM attributes p WHERE p.name='custom-progress-project-id' AND p.value='${escapedProjectId}') AND b.id IN (SELECT r.block_id FROM attributes r WHERE r.name='custom-progress-role' AND r.value IN ('project-progress-page','project-profile','stage-ledger','artifact-index','project-state','workstream-state')) ORDER BY b.id LIMIT 100`);
    // 先按属性取得候选标识，避免 OR 相关子查询按 created 索引逐块扫描真实文库。
    const eventColumns = view === 'compact' ? 'b.id, b.box, b.created' : 'b.id, b.box, b.root_id, b.content, b.created, b.updated, b.hpath, b.type';
    const allEventRowsRaw = await searchApi.querySQL(client, `SELECT ${eventColumns} FROM blocks b WHERE b.id IN (SELECT block_id FROM attributes WHERE name='custom-progress-project-id' AND value='${escapedProjectId}' AND block_id IN (SELECT block_id FROM attributes WHERE name='custom-progress-role' AND value='event') UNION SELECT block_id FROM attributes WHERE name='custom-provenance-project-id' AND value='${escapedProjectId}' AND block_id IN (SELECT block_id FROM attributes WHERE name='custom-provenance-kind' AND value='event')) ORDER BY b.created DESC LIMIT 501`);

    const projectionRows = projectionRowsRaw.map(asBlockRow).filter((row): row is BlockRow => Boolean(row));
    const chronologyComplete = allEventRowsRaw.length <= 500;
    const allEventRows = allEventRowsRaw.slice(0, 500).map(asBlockRow).filter((row): row is BlockRow => Boolean(row));
    const readableEventRows = allEventRows.filter((row) => typeof row.box === 'string' && permMgr.canRead(row.box));
    const candidateEventIds = readableEventRows
        .map(rowId)
        .filter(Boolean);
    const allEventAttrs = await readSnapshotBatch(client, candidateEventIds, blockApi.batchGetBlockAttrs, markMissing('project_event'));
    const allEventIds = candidateEventIds.filter(id => !missingIds.has(id));
    const chronologicalEvents = readableEventRows
        .filter(row => !missingIds.has(row.id))
        .map((row) => normalizeSnapshotEvent(row, allEventAttrs[row.id] || {}))
        .sort(compareSnapshotEvents);
    const knowledgeEventIds = allEventIds.filter((id) => allEventAttrs[id]?.['custom-provenance-kind'] === 'event');
    const scopedEvents = chronologicalEvents.filter(event => matchesWorkstream(event.attributes['custom-progress-workstream']));
    const visibleEventRows = scopedEvents.slice(0, eventLimit);
    const detailIds = view === 'compact'
        ? projectionRows.filter(row => row.box && permMgr.canRead(row.box)).map(row => row.id)
        : await readableIds(client, permMgr, [...projectionRows.map(row => row.id), ...visibleEventRows.map(row => row.id)], markMissing('snapshot_detail'));
    const attrsById = await readSnapshotBatch(client, detailIds, blockApi.batchGetBlockAttrs, markMissing('snapshot_detail'), allEventAttrs);
    const artifactIndexRow = projectionRows.find((row) => attrsById[row.id]?.['custom-progress-role'] === 'artifact-index');
    const kramdownIds = view === 'full'
        ? detailIds
        : view !== 'compact' && artifactIndexRow ? [artifactIndexRow.id] : [];
    const kramdownById = await readSnapshotBatch(client, kramdownIds.filter(id => !missingIds.has(id)), blockApi.getBlockKramdowns, markMissing('snapshot_markdown'));

    const projections = projectionRows
        .filter((row) => detailIds.includes(row.id) && !missingIds.has(row.id))
        .map((row) => ({
            ...row,
            role: attrsById[row.id]?.['custom-progress-role'],
            workstream: attrsById[row.id]?.['custom-progress-workstream'] || undefined,
            ...(view === 'full' ? {
                kramdown: attrsById[row.id]?.['custom-progress-role'] === 'project-progress-page'
                    ? ''
                    : clip(kramdownById[row.id], 8000),
            } : {}),
            attributes: filteredAttrs(attrsById[row.id] || {}),
        }));
    const progressPage = projections.filter((item) => item.role === 'project-progress-page');
    const repairPlan = view === 'compact' ? null : await buildProjectionRepairPlan(client, projectId, progressPage[0]?.id, projections, markMissing('projection_repair'));
    const diagnostics: SnapshotDiagnostic[] = [];
    for (const role of SNAPSHOT_ROLES) {
        const matching = projections.filter((item) => item.role === role);
        const expectedMany = role === 'workstream-state';
        if (!expectedMany && matching.length === 0) diagnostics.push({ code: `${role}_missing`, severity: 'warning', status: 'missing', message: `缺少 ${role} 投影。` });
        if (!expectedMany && matching.length > 1) diagnostics.push({ code: `${role}_duplicate`, severity: 'error', status: 'invalid', message: `${role} 投影不唯一。` });
    }
    if (selection.bindingStatus && selection.bindingStatus !== 'available') diagnostics.push({ code: 'project_binding_stale', severity: 'warning', status: 'stale', message: `项目绑定状态为 ${selection.bindingStatus}。` });
    if (!chronologyComplete) diagnostics.push({ code: 'event_chronology_truncated', severity: 'error', status: 'invalid', message: '事件超过 500 条，时间线窗口不完整；不得据此更新状态投影。' });
    if (repairPlan || (view === 'compact' && projections.some(item => item.type === 'h' && item.role && item.role !== 'project-progress-page'))) {
        diagnostics.push({ code: 'legacy_projection_layout', severity: 'warning', status: 'stale',
            message: '检测到旧投影标题结构。使用 summary 读取修复预览。' });
    }

    const latestEvent = chronologicalEvents[0];
    const projectState = projections.find((item) => item.role === 'project-state');
    if (chronologyComplete && latestEvent && projectState && projectState.attributes['custom-progress-last-event-id'] !== latestEvent.id) {
        diagnostics.push({ code: 'project_state_lagging', severity: 'warning', status: 'stale', blockId: projectState.id, message: '项目状态投影落后于事件流。' });
    }
    const sourceFreshness = sourceProbe ? await readSourceFreshness(client, record, projections,
        progressPage.length === 1 ? progressPage[0].id : undefined, diagnostics, sourceProbe.allowed) : undefined;
    const workstreamHeads = new Map<string, SnapshotEvent>();
    for (const event of chronologicalEvents) {
        const workstream = event.attributes['custom-progress-workstream'];
        if (workstream && !workstreamHeads.has(workstream)) workstreamHeads.set(workstream, event);
    }
    for (const state of projections.filter((item) => item.role === 'workstream-state')) {
        const latestId = workstreamHeads.get(state.workstream || '')?.id;
        if (chronologyComplete && latestId && state.attributes['custom-progress-last-event-id'] !== latestId && matchesWorkstream(state.workstream)) diagnostics.push({ code: 'workstream_state_lagging', severity: 'warning', status: 'stale', blockId: state.id, workstream: state.workstream, message: `工作线 ${state.workstream || '未命名'} 的状态投影落后。` });
    }

    const stateWorkstreams = new Set<string>();
    const pageId = progressPage[0]?.id;
    const mindmapRootId = pageId ? attrsById[pageId]?.[MINDMAP_ROOT_ATTR] : undefined;
    if (pageId && progressPage.length === 1 && (chronologyComplete && workstreamHeads.size || mindmapRootId && view !== 'compact')) {
        // SQL 的 parent_id 会指向标题；原生直接子块才与写入侧的状态定位一致。
        const children = await readSnapshotBlock(pageId, () => blockApi.getChildBlocks(client, pageId), markMissing('project_progress_page'));
        const directIds = new Set((children || []).map(block => block.id));
        if (children && mindmapRootId && !directIds.has(mindmapRootId) && view !== 'compact' && await isMissingMindmapRoot(client, mindmapRootId)) {
            markMissing('mindmap_binding', () => [pageId])(mindmapRootId);
        }
        for (const item of projections) {
            if (!directIds.has(item.id) || item.attributes['custom-progress-project-id'] !== projectId
                || !['l', 'p'].includes(item.type ?? '')) continue;
            if (item.role === 'project-state') stateWorkstreams.add('project');
            if (item.role === 'workstream-state' && item.workstream) stateWorkstreams.add(item.workstream);
        }
    }
    const workstreams = projections.filter(item => item.role === 'workstream-state' && matchesWorkstream(item.workstream));
    const overview = projectState || projections.find(item => item.role === 'project-profile');
    const project = {
        projectId,
        name: projectDisplayName(hub, projectId),
        hubBlockId: record.hubBlockId,
        sourceKind: record.sourceKind,
        bindingStatus: selection.bindingStatus,
        matchType: selection.matchType,
    };
    if (view === 'compact') {
        if (missingIds.size > 0) diagnostics.unshift(missingDiagnostic());
        return { compact: await compactSnapshot(client, {
            project, progressPageId: progressPage[0]?.id, overview, latestEvent,
            chronologyComplete, workstreamHeads, stateWorkstreams, diagnostics, matchesWorkstream, sourceFreshness,
        }) };
    }

    const events = visibleEventRows
        .filter((row) => detailIds.includes(row.id) && !missingIds.has(row.id))
        .map((row) => ({
            ...row,
            ...(view === 'full' ? { kramdown: clip(kramdownById[row.id], 1600) } : {}),
            attributes: filteredAttrs(allEventAttrs[row.id] || attrsById[row.id] || {}),
        }));

    const markMissingSession = markMissing('provenance_session');
    const sessionCandidates = await listProjectProvenanceSessions(client, projectId, 100,
        ids => readSnapshotBatch(client, ids, readLiveBlockAttrs, markMissingSession));
    const readableSessionIds = new Set(await readableIds(client, permMgr, sessionCandidates.map((session) => session.blockId), markMissingSession));
    const readableSessions = sessionCandidates.filter((session) => readableSessionIds.has(session.blockId));
    const visibleSessions = readableSessions.slice(0, sessionLimit).map((session) => ({
        ...session,
        validation: parsed.validateSessions === false ? undefined : validateLocalAgentSession(session),
    }));
    const registeredSessionKeys = new Set(readableSessions.map((session) => `${session.provider}\u0000${session.sessionId}`));

    const knowledgeEventAttrs = Object.fromEntries(knowledgeEventIds.map((id) => [id, allEventAttrs[id] || {}]));
    const targetsByEvent = new Map(knowledgeEventIds.map((eventId): [string, string[]] => {
        try {
            const parsedIds = JSON.parse(knowledgeEventAttrs[eventId]?.['custom-provenance-target-atom-ids'] || '[]');
            return [eventId, Array.isArray(parsedIds) ? parsedIds.filter((id): id is string => typeof id === 'string') : []];
        } catch {
            return [eventId, []];
        }
    }));
    const refsByEvent = await readProvenanceEventReferences(client, targetsByEvent);
    const eventsByTarget = new Map<string, string[]>();
    for (const [eventId, targetIds] of targetsByEvent) for (const id of new Set(targetIds)) {
        eventsByTarget.set(id, [...(eventsByTarget.get(id) || []), eventId]);
    }
    // 只查显式项目归属和资料角色；不按全库 name/alias 推断来源。
    const sourceRows: BlockRow[] = [];
    for (let offset = 0; ; offset += 60) {
        const rows = await searchApi.querySQL(client, `SELECT b.id, b.box, b.content, b.updated, b.hpath FROM blocks b WHERE b.id IN (SELECT block_id FROM attributes WHERE name IN ('custom-source-project-id','custom-provenance-project-id') AND value='${escapedProjectId}') AND b.id IN (SELECT block_id FROM attributes WHERE name='custom-source-role' AND value IN ('source-document','source-entry')) ORDER BY b.id LIMIT 60 OFFSET ${offset}`);
        sourceRows.push(...rows.map(asBlockRow).filter((row): row is BlockRow => Boolean(row)));
        if (rows.length < 60) break;
    }
    const markMissingSource = markMissing('project_source');
    const readableSourceIds = await readableIds(client, permMgr, sourceRows.filter((row) => row.box && permMgr.canRead(row.box)).map((row) => row.id), markMissingSource);
    const sourceAttrs = await readSnapshotBatch(client, readableSourceIds, blockApi.batchGetBlockAttrs, markMissingSource);
    const sourceConflicts: string[] = [];
    const sourceIds = readableSourceIds.filter((id) => {
        const attrs = sourceAttrs[id] || {};
        const sourceProject = attrs['custom-source-project-id'];
        const provenanceProject = attrs['custom-provenance-project-id'];
        if (sourceProject && provenanceProject && sourceProject !== provenanceProject) {
            sourceConflicts.push(id);
            return false;
        }
        return (sourceProject || provenanceProject) === projectId
            && ['source-document', 'source-entry'].includes(attrs['custom-source-role']);
    });
    const markMissingTarget = markMissing('provenance_event_target', id => eventsByTarget.get(id) || []);
    const candidateAtomIds = [...new Set([...await readableIds(client, permMgr, [...eventsByTarget.keys()], markMissingTarget), ...sourceIds])];
    const atomAttrs = await readSnapshotBatch(client, candidateAtomIds, blockApi.batchGetBlockAttrs,
        id => eventsByTarget.has(id) ? markMissingTarget(id) : markMissingSource(id), sourceAttrs);
    const readableAtomIds = candidateAtomIds.filter(id => !missingIds.has(id));
    const atomRows: unknown[] = [];
    for (const ids of chunks(readableAtomIds, 60)) {
        atomRows.push(...await searchApi.querySQL(client, `SELECT id, content, markdown, updated, hpath FROM blocks WHERE id IN (${ids.map((id) => `'${escapeSqlString(id)}'`).join(',')})`));
    }
    const atomRowsById = new Map(atomRows.map((row) => [rowId(row), row as Record<string, string>]));
    const knowledgeProducts = readableAtomIds.map((id) => ({
        id,
        title: atomRowsById.get(id)?.content || '',
        ...(atomRowsById.get(id)?.markdown ? { formattedExcerpt: atomRowsById.get(id)!.markdown, textBasis: 'kernel-markdown' } : {}),
        hpath: atomRowsById.get(id)?.hpath || undefined,
        updated: atomRowsById.get(id)?.updated || undefined,
        name: atomAttrs[id]?.name || '',
        alias: atomAttrs[id]?.alias || '',
        verificationStatus: atomAttrs[id]?.['custom-verification-status'] || '',
        verificationStale: atomAttrs[id]?.['custom-verification-stale'] === 'true',
        verificationEvidence: atomAttrs[id]?.['custom-verification-evidence'] || '',
        atomType: atomAttrs[id]?.['custom-atom-type'] || '',
        ...(sourceIds.includes(id) ? {
            productType: atomAttrs[id]?.['custom-source-role'],
            projectId,
            sourceRole: atomAttrs[id]?.['custom-source-role'],
            sourceMetadata: Object.fromEntries(Object.entries(atomAttrs[id] || {}).filter(([name]) => [
                'custom-source-url', 'custom-source-hash', 'custom-source-checked',
            ].includes(name))),
        } : {}),
    }));

    for (const id of sourceConflicts) diagnostics.push({ code: 'source_project_conflict', severity: 'warning', status: 'invalid', blockId: id, message: '资料的显式项目归属属性冲突，已排除该资料；请核对原记录。' });

    for (const eventId of allEventIds) {
        const attrs = allEventAttrs[eventId] || {};
        const isKnowledge = attrs['custom-provenance-kind'] === 'event';
        for (const key of eventSessionKeys(attrs)) {
            if (!registeredSessionKeys.has(key)) diagnostics.push({ code: 'orphan_event_session', severity: 'error', status: 'invalid', blockId: eventId, message: '事件引用的会话未在当前项目注册表中找到。' });
        }
        if (!isKnowledge) continue;
        const fixed = {
            'custom-progress-role': 'event',
            'custom-progress-schema': '1',
            'custom-progress-kind': 'knowledge',
        };
        const conflicting = Object.entries(fixed).some(([name, value]) => attrs[name] && attrs[name] !== value);
        const missing = [...Object.keys(fixed), 'custom-progress-workstream'].filter((name) => !attrs[name]);
        const targetIds = targetsByEvent.get(eventId) || [];
        const eventRefs = refsByEvent.get(eventId);
        const hasRefs = targetIds.length > 0 && targetIds.every((id) => eventRefs?.has(id) || missingIds.has(id));
        const sessionsValid = eventSessionKeys(attrs).every((key) => registeredSessionKeys.has(key));
        if (conflicting || !hasRefs || !sessionsValid) diagnostics.push({ code: 'knowledge_event_invalid', severity: 'error', status: 'invalid', blockId: eventId, message: '知识事件存在冲突属性、缺失引用或孤儿会话。' });
        else if (missing.length > 0) diagnostics.push({ code: 'knowledge_event_historical', severity: 'info', status: 'historical_repairable', blockId: eventId, message: `历史知识事件缺少可重放补齐的属性：${missing.join(', ')}。` });
    }

    const names = new Map<string, string[]>();
    for (const atom of knowledgeProducts) {
        const normalized = normalizeProjectName(atom.name);
        if (!normalized) continue;
        names.set(normalized, [...(names.get(normalized) || []), atom.id]);
    }
    for (const [name, ids] of names) {
        if (ids.length > 1) diagnostics.push({ code: 'duplicate_atom_name', severity: 'error', status: 'invalid', message: `项目知识产物存在重复 name：${name}。` });
    }

    const readWorkingBlock = (id: string) => readSnapshotBlock(id, () => readWorkingProjection(client, id), markMissing('working_projection'));
    const workingSet = view === 'working_set' ? await Promise.all([
        overview ? readWorkingBlock(overview.id) : null,
        Promise.all(workstreams.slice(0, parsed.workstreams?.length ?? 10).map(async row => {
            const result = await readWorkingBlock(row.id);
            return result ? { id: row.id, workstream: row.workstream, lastEventId: row.attributes['custom-progress-last-event-id'] || null, ...result } : null;
        })).then(rows => rows.filter(row => row !== null)),
    ]) : null;
    const artifactIndex = projections.find((item) => item.role === 'artifact-index');
    const projectArtifacts = parseArtifactPaths(artifactIndex ? kramdownById[artifactIndex.id] || '' : '', record.manifest?.entries || []);
    let artifactEntries = projectArtifacts;
    if (workingSet && parsed.workstreams) {
        const notes = workingSet[1].map(row => row.artifactMarkdown.replace(/\\/g, '/'));
        const possiblePaths = projectArtifacts.filter(entry => notes.some(note => declaresArtifact(note, entry.relativePath, true)));
        const rootProbe = possiblePaths.find(entry => notes.some(note => declaresArtifact(note, entry.relativePath, true) && !declaresArtifact(note, entry.relativePath)));
        const resolved = rootProbe && await resolveProjectSource(client, { projectId, relativePath: rootProbe.relativePath });
        const root = resolved && rootProbe ? resolved.resolvedPath.replace(/\\/g, '/').slice(0, -rootProbe.relativePath.length) : '';
        artifactEntries = possiblePaths.filter(entry => notes.some(note => declaresArtifact(note, entry.relativePath)
            || (root && declaresArtifact(note, root + entry.relativePath))));
    }
    const artifacts = [];
    for (const entry of artifactEntries.slice(0, workingSet ? 10 : 100)) {
        const resolved = await resolveProjectSource(client, { projectId, relativePath: entry.relativePath });
        artifacts.push({ ...entry, resolvedPath: resolved.resolvedPath, exists: resolved.exists, pathType: resolved.pathType, revisionVerified: resolved.revisionVerified });
        if (!resolved.exists) diagnostics.push({ code: 'artifact_missing', severity: 'warning', status: 'missing', message: `权威产物不存在：${entry.relativePath}。` });
    }

    const scopedWorkstreams = parsed.workstreams ? {
        requested: parsed.workstreams,
        missing: parsed.workstreams.filter(name => !workstreams.some(item => item.workstream === name)),
    } : undefined;
    if (missingIds.size > 0) diagnostics.unshift(missingDiagnostic());
    return {
        view,
        status: progressPage.length === 0 ? 'needs_initialization' : 'ready',
        project,
        progressPage: progressPage[0] ? {
            id: progressPage[0].id,
            content: progressPage[0].content,
            hpath: progressPage[0].hpath,
            created: progressPage[0].created,
            updated: progressPage[0].updated,
            attributes: progressPage[0].attributes,
        } : null,
        mindmap: progressPage[0] ? {
            rootId: attrsById[progressPage[0].id]?.[MINDMAP_ROOT_ATTR] || null,
            autoSync: attrsById[progressPage[0].id]?.[MINDMAP_AUTO_ATTR] === 'true',
        } : null,
        projections: {
            projectProfile: projections.find((item) => item.role === 'project-profile') || null,
            stageLedger: projections.find((item) => item.role === 'stage-ledger') || null,
            artifactIndex: artifactIndex || null,
            projectState: projectState || null,
            workstreams,
        },
        events,
        sessions: visibleSessions,
        knowledgeProducts,
        artifacts,
        sourceFreshness,
        diagnostics,
        repairPlan,
        chronology: {
            complete: chronologyComplete,
            scannedCount: allEventIds.length,
            projectHead: chronologyComplete ? eventHead(latestEvent) : null,
            workstreamHeads: chronologyComplete
                ? [...workstreamHeads.entries()].filter(([workstream]) => matchesWorkstream(workstream)).map(([workstream, event]) => ({
                    workstream, ...eventHead(event), hasStateBlock: stateWorkstreams.has(workstream),
                }))
                : [],
        },
        localProbeBaseline: {
            latestEventAt: chronologyComplete ? latestEvent?.occurredAt || null : null,
            latestHandoffAt: chronologyComplete ? chronologicalEvents.find((event) => event.attributes['custom-progress-kind'] === 'handoff')?.occurredAt || null : null,
            weakBaseline: !chronologyComplete || !chronologicalEvents.some((event) => event.attributes['custom-progress-kind'] === 'handoff'),
            tierA: (record.manifest?.entries || []).filter((entry) => entry.tier === 'A').map((entry) => ({
                relativePath: entry.relativePath,
                size: entry.size,
                modifiedAt: entry.modifiedAt,
                hash: entry.hash,
                sourceRevision: entry.sourceRevision,
            })),
        },
        pagination: {
            events: { total: scopedEvents.length, totalExact: chronologyComplete, limit: eventLimit, hasMore: scopedEvents.length > eventLimit || !chronologyComplete },
            sessions: { total: readableSessions.length, totalExact: sessionCandidates.length < 100, limit: sessionLimit, hasMore: readableSessions.length > sessionLimit },
            artifacts: { total: artifactEntries.length, limit: 100, hasMore: artifactEntries.length > 100 },
            knowledgeProducts: { total: knowledgeProducts.length, totalExact: chronologyComplete, hasMore: false, complete: chronologyComplete, nextOffset: null },
            workstreams: { total: workstreams.length, hasMore: false },
            diagnostics: { total: diagnostics.length, limit: 500, hasMore: !chronologyComplete },
        },
        localPathsIncluded: artifacts.length > 0,
        localPathDisclosure: 'Only artifact-index entries are resolved; workspaceRoot and arbitrary relative paths are not returned.',
        ...(scopedWorkstreams ? { workstreamScope: scopedWorkstreams } : {}),
        ...(workingSet ? { workingSet: {
            current: overview && workingSet[0] ? {
                id: overview.id,
                fields: Object.fromEntries(Object.entries(workingSet[0].fields).filter(([key]) => !scopedWorkstreams || key !== 'artifacts')),
                truncatedFields: workingSet[0].truncatedFields.filter(key => !scopedWorkstreams || key !== 'artifacts'),
            } : null,
            workstreams: workingSet[1].map(({ artifactMarkdown: _artifactMarkdown, ...row }) => row),
            artifactScope: scopedWorkstreams ? {
                basis: 'declared_workstream_paths',
                projectIndexEntries: projectArtifacts.length,
                matchedEntries: artifactEntries.length,
                ...(artifactEntries.length ? {} : { reason: 'no_registered_paths_declared_in_selected_workstreams' }),
            } : undefined,
        } } : {}),
    };
}

export const PROJECT_VARIANTS: ActionVariant<ProjectAction>[] = [
    createZodActionVariant('record_review', RecordReviewSchema, '按当前依据登记 Agent 核验记录并回读。保留历史，不提升核验等级。'),
    createZodActionVariant('paper_manifest', PaperManifestSchema, 'paperKey 或 paperKeys 单快照核对归属。proof 追踪证明责任，auditWorkstream 检查结构和来源。'),
    createZodActionVariant('audit_integrity', AuditIntegritySchema, '只读核查清单、资料、目录、原子、关系、进度和入口的实际覆盖。'),
    createZodActionVariant('compile_milestone', CompileMilestoneSchema, '批次归档和知识化。按阶段提交，恢复点未确认立即停止；同请求编号续接。'),
    createZodActionVariant('snapshot', ProjectSnapshotSchema, '按需读取项目状态。compact 核对当前状态和事件头，working_set 供项目接续。'),
    createZodActionVariant('sync_mindmap', ProjectSyncMindmapSchema, '在既有项目进度页生成或增量同步原生思维导图；要求思源 3.8.6，人工修改冲突时停止。'),
    createZodActionVariant('advance_projection', ProjectAdvanceProjectionSchema, '用已登记的最新事件更新权威状态。cursorOnly=true 可只推进旧段落状态的事件游标。'),
    createZodActionVariant('archive_progress', ProjectArchiveProgressSchema, '将指定月份的已满 30 天的历史进展移入归档页，保留原块标识及热区引用。'),
];

const projectTool = defineTool<ProjectAction>({
    name: PROJECT_TOOL_NAME,
    description: '🧭 读取项目快照、推进状态投影、归档历史进展及同步项目导图。',
    variants: PROJECT_VARIANTS,
    actionSchema: ProjectActionSchema,
    aggregateOptions: {
        guidance: [
            'snapshot 是 Agent 恢复项目状态的唯一机器读取入口；query_embed 仅供人类界面展示。',
            'cwd、projectId、projectName 三选一；项目名只做精确匹配，失败后由 Skill 使用 file.list_project_sources 展示候选。',
            '返回的绝对路径仅来自已登记 artifact-index，不包含 workspaceRoot，也不支持任意路径探测。',
        ],
        actionHints: {
            snapshot: '默认 summary；只核对状态、事件头和绑定时用 compact；接续时用 working_set，查完整材料时用 full。',
            sync_mindmap: '先严格预检；只有 allowStaleWorkstreams 点名的滞后工作线可以带标记同步，其他阻塞须处理。',
            advance_projection: '先登记事件，再一次推进指定投影。状态块是版本和游标权威。sourceWorkstream 引用其他工作线时回显 cursorAction=unchanged_cross_workstream。',
            archive_progress: '按月份严格预检，归档有明确日期且已满 30 天的历史条目；归档页保留原块标识，热区保留索引。',
        },
    },
    handlers: {
        compile_milestone: async () => { throw new Error('阶段编译需要严格写入网关。'); },
        record_review: async ({client,permMgr,rawArgs})=>{
            const plan=await planResearchReview(client,permMgr,rawArgs);
            if (plan.hash!==(rawArgs as {[VERIFIED_WRITE_STATE_HASH]?:string})[VERIFIED_WRITE_STATE_HASH]) throw Error('预检状态已改变，重新预检。');
            const {id,basis,result,semantic}=plan.input;
            const at=new Date().toISOString();
            const record=semantic && {...semantic,basis,reviewedAt:at};
            const entry={...result,basis,at,semantic:record};
            const patch:Record<string,string>={[progressKey]:JSON.stringify([...plan.previous,entry])};
            if (record) {
                patch['custom-math-review']=JSON.stringify(record);
                if (plan.prior) patch['custom-prior-review-'+Date.now()]=plan.prior;
            }
            const current=await validateBlockAttributeMutation(client,permMgr,id,patch);
            if (hashWriteState([current[progressKey]||'[]',current['custom-math-review']||''])!==plan.input.revision)
                throw Error('已有新裁决，请重新读取。');
            await blockApi.setBlockAttrs(client,id,patch);
            const actual=await blockApi.getBlockAttrs(client,id);
            if(Object.entries(patch).some(([key,v])=>actual[key]!==v)) throw Error('裁决回读不一致，核查写入回执。');
            return createJsonResult({id,entry,historyLength:plan.previous.length+1,
                revision:hashWriteState([actual[progressKey],actual['custom-math-review']||'']),
                verification:'review-attribute-readback'});
        },
        paper_manifest: async ({ client, rawArgs, permMgr }) => {
            const args = PaperManifestSchema.parse(rawArgs);
            const config = args.auditAV && await loadToolConfigFromApiFileWithStatus(client);
            const av = !!(config?.ok && config.config.av.enabled && config.config.av.actions.get);
            return createJsonResult(await paperManifest(client, permMgr, args, av));
        },
        audit_integrity: async ({ client, rawArgs, permMgr }) => {
            const args = AuditIntegritySchema.parse(rawArgs);
            const config = await loadToolConfigFromApiFileWithStatus(client);
            const file = config.ok && config.config.file.enabled && config.config.file.actions.read_project_source;
            const av = config.ok && config.config.av.enabled && config.config.av.actions.get;
            const result = await buildSnapshot(client, permMgr, { action: 'snapshot', projectId: args.projectId, view: 'full', validateSessions: false }, { allowed: !!file });
            if ('denied' in result && result.denied) return result.denied as ToolResult;
            if (!('knowledgeProducts' in result) || !result.knowledgeProducts || !result.project?.hubBlockId) {
                return createJsonResult({ action: args.action, confirmedIssues: [], unverified: [{ code: 'project_unavailable' }], coverage: {}, repairPlan: [] });
            }
            return createJsonResult(await auditIntegrity(client, permMgr, args, result.project.hubBlockId, result.knowledgeProducts,
                result.diagnostics ?? [], !!file, !!av, !!(file && config.ok && config.config.file.actions.scan_project_manifest)));
        },
        sync_mindmap: async ({ client, rawArgs, permMgr }) => {
            const parsed = ProjectSyncMindmapSchema.parse(rawArgs);
            const plan = await projectMindmapPlan(client, permMgr, parsed.projectId, parsed.display, parsed.allowStaleWorkstreams, parsed.rebindIfMissing).catch(error => {
                if (error instanceof ProjectMindmapBlockedError) return error;
                throw error;
            });
            if (plan instanceof ProjectMindmapBlockedError) return { ...createJsonResult({ error: { code: plan.code, message: plan.message, blockingDiagnostics: plan.blockingDiagnostics } }), isError: true };
            const verifiedHash = (rawArgs as { [VERIFIED_WRITE_STATE_HASH]?: string })[VERIFIED_WRITE_STATE_HASH];
            if (verifiedHash !== undefined && verifiedHash !== hashWriteState(plan)) {
                throw createSemanticError('state_changed', '导图绑定或内容在预检后发生变化，未执行同步。');
            }
            const result = await executeMindmapPlan(client, plan, parsed.autoSync ?? true);
            // 无变化时未写笔记，外层严格协议仍执行状态回读，无须再检查和刷新整页。
            if (result.status === 'unchanged') return createJsonResult(result);
            // 回读实际正文和层级，不能仅用管理属性作为成功证据。
            await projectMindmapPlan(client, permMgr, parsed.projectId, undefined, parsed.allowStaleWorkstreams);
            return applyUiRefresh(client, createJsonResult(result), [{ type: 'reloadProtyle', id: plan.pageId }]);
        },
        advance_projection: async ({ client, rawArgs, permMgr }) => {
            const result = await advanceProjectProjection(client, permMgr, ProjectAdvanceProjectionSchema.parse(rawArgs), (rawArgs as { [VERIFIED_WRITE_STATE_HASH]?: string })[VERIFIED_WRITE_STATE_HASH]);
            return result.changed ? applyUiRefresh(client, createJsonResult(result), [{ type: 'reloadProtyle', id: result.pageId }]) : createJsonResult(result);
        },
        archive_progress: async ({ client, rawArgs, permMgr }) => {
            const result = await archiveProjectProgress(client, permMgr, ProjectArchiveProgressSchema.parse(rawArgs), (rawArgs as { [VERIFIED_WRITE_STATE_HASH]?: string })[VERIFIED_WRITE_STATE_HASH]);
            return result.changed ? applyUiRefresh(client, createJsonResult(result), [{ type: 'reloadProtyle', id: result.pageId }]) : createJsonResult(result);
        },
        snapshot: async ({ client, rawArgs, permMgr }) => {
            const parsed = ProjectSnapshotSchema.parse(rawArgs);
            const config = await loadToolConfigFromApiFileWithStatus(client);
            const result = await buildSnapshot(client, permMgr, parsed, {
                allowed: config.ok && config.config.file.enabled === true && config.config.file.actions.read_project_source === true,
            });
            if ('denied' in result && result.denied) return result.denied as ToolResult;
            if ('compact' in result && result.compact) return createJsonResult(result.compact);
            if (parsed.view === 'compact') {
                const candidates = 'candidates' in result ? result.candidates : undefined;
                return createJsonResult({
                    ...result, view: 'compact',
                    ...(candidates ? {
                        candidates: candidates.slice(0, 4).map(row => ({ ...row, name: clip(row.name, 60) })),
                        candidatesTotal: candidates.length,
                        candidatesTruncated: candidates.length > 4 || candidates.slice(0, 4).some(row => row.name.length > 60),
                    } : {}),
                });
            }
            const projectId = result.project?.projectId;
            const projectHubId = result.project && 'hubBlockId' in result.project ? result.project.hubBlockId : undefined;
            const diagnostics = 'diagnostics' in result ? result.diagnostics : [];
            const recommendedPlaybook = diagnostics.some(row => ['duplicate_atom_name', 'source_project_conflict', 'orphan_event_session', 'knowledge_event_invalid'].includes(row.code))
                ? workflowRecommendation('kb-health-audit')
                : diagnostics.some(row => ['project_state_lagging', 'workstream_state_lagging'].includes(row.code))
                    ? workflowRecommendation('milestone-compile') : undefined;
            if (parsed.view === 'working_set' && 'projections' in result && result.workingSet) {
                const { current, workstreams, artifactScope } = result.workingSet;
                return createJsonResult({ action: parsed.action, view: parsed.view, status: result.status, project: result.project,
                    ...(config.ok && config.config.literature.enabled && config.config.literature.actions.find_evidence
                        ? { literatureEntry: { tool: 'literature', operation: 'find_evidence',
                            hint: '已有论文按 DOI 或题名先查可读目录，项目归属另核。仅限本项目时传 projectId。' } } : {}),
                    goal: current?.fields.goal ?? null, current, workstreams, artifactScope,
                    events: result.events.map(({ id, content, occurredAt, attributes }) => ({ id, occurredAt, workstream: attributes['custom-progress-workstream'] || null, eventText: clip(content, 300) })),
                    artifacts: result.artifacts, artifactIndexId: result.projections.artifactIndex?.id ?? null,
                    diagnostics: diagnostics.slice(0, 10), chronologyComplete: result.chronology.complete,
                    ...(result.sourceFreshness?.legacyVersionDeclarations && { legacyVersionDeclarations: result.sourceFreshness.legacyVersionDeclarations }),
                    pagination: { events: result.pagination.events, workstreams: { total: result.projections.workstreams.length, returned: workstreams.length },
                        artifacts: { total: result.pagination.artifacts.total, returned: result.artifacts.length }, diagnostics: { total: diagnostics.length, returned: Math.min(10, diagnostics.length) } },
                    workstreamScope: result.workstreamScope, knowledgeProtocol: KNOWLEDGE_PROTOCOL, recommendedPlaybook,
                });
            }
            const literature = projectId && config.ok && config.config.literature.enabled && config.config.literature.actions.find_evidence
                ? await import('../literature/library').then(({ discoverLiteratureLibraries }) => discoverLiteratureLibraries(client, permMgr, projectId))
                    .then(libraries => ({ status: 'available', libraries })).catch(() => ({ status: 'unavailable', libraries: [] }))
                : undefined;
            const products = 'knowledgeProducts' in result ? result.knowledgeProducts : [];
            const atoms = products.filter(row => row.atomType && !row.sourceRole);
            const [knowledgeUpdate, knowledgeCatalogs, knowledgeRelations] = await Promise.all([
                projectId && projectHubId
                    ? readKnowledgeUpdateLedger(client, projectHubId, projectId).catch(() => ({ status: 'unavailable' }))
                    : undefined,
                projectId && config.ok && config.config.av.enabled && config.config.av.actions.render
                    ? discoverProjectKnowledgeCatalogs(client, permMgr, projectId)
                        .then(catalogs => ({ status: 'available', catalogs })).catch(() => ({ status: 'unavailable', catalogs: [] }))
                    : undefined,
                parsed.includeRelations && projectId
                    ? readKnowledgeRelations(client, permMgr, atoms.map(row => row.id)).catch(() => ({ status: 'unavailable' }))
                    : undefined,
            ]);
            const response = {
                action: parsed.action,
                ...result,
                knowledgeProtocol: KNOWLEDGE_PROTOCOL,
                ...(recommendedPlaybook ? { recommendedPlaybook } : {}),
                ...(literature ? { literature } : {}),
                ...(knowledgeUpdate ? { knowledgeUpdate } : {}),
                ...(knowledgeCatalogs ? { knowledgeCatalogs } : {}),
                ...(knowledgeRelations ? { knowledgeRelations } : {}),
                ...(projectId ? { knowledgeCounts: {
                    listedSources: products.filter(row => Boolean(row.sourceRole)).length,
                    listedAtoms: atoms.length,
                } } : {}),
            };
            return createJsonResult((parsed.view ?? 'summary') === 'summary' ? summarizeSnapshot(response, parsed.productOffset) : response);
        },
    },
});

export function listProjectTools(config: CategoryToolConfig<ProjectAction>) {
    return projectTool.listTools(config);
}

export async function callProjectTool(
    client: SiYuanClient,
    args: Record<string, unknown> | undefined,
    config: CategoryToolConfig<ProjectAction>,
    permMgr: PermissionManager,
): Promise<ToolResult> {
    return projectTool.callTool(client, args, config, permMgr);
}
