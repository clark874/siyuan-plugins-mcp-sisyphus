import { z } from 'zod';
import type { SiYuanClient } from '../../api/client';
import { batchGetBlockAttrs, getBlockKramdown } from '../../api/block';
import { getIDsByHPath, getHPathByID } from '../../api/document';
import { querySQL } from '../../api/search';
import type { PermissionManager } from '../../core/permissions';
import type { ToolCategory, ToolConfig } from '../../core/config';
import { AvCellUpdateItemSchema, FsWriteAtomsSchema, ProjectAdvanceProjectionSchema, ProvenanceRecordEventSchema } from '../../core/types';
import { isKnowledgeRelationDirectionAllowed, KNOWLEDGE_RELATION_KINDS } from '../../core/knowledge-write-contract';
import { readProvenanceEventReferences } from '../../core/provenance';
import { readProjectSourceState } from '../../core/project-sources';
import { createFreshUuidV7, stripSafetyFields, receiptQuery, type WriteSafetyLedger } from '../../core/write-safety-ledger';
import { hashWriteState } from '../../core/write-safety-hash';
import type { WritePreflightSigner } from '../../core/write-preflight-lease';
import { atomId } from '../fs/knowledge-write';
import { ensurePermissionForAvId, extractAvRowLookup } from '../av/handlers';
import { discoverProjectKnowledgeCatalogs } from './knowledge-catalog';
import { resolveFsScopePath } from '../internal/helpers/fs-path';
import { ensurePermissionForDocumentId, escapeSqlString } from '../internal/context';
import { createJsonResult } from '../internal/shared';

const id = z.string().regex(/^\d{14}-[a-z0-9]{7}$/);
const endpoint = z.union([id, z.string().regex(/^\$.+/)]);
export const CompileMilestoneSchema = z.object({
    action: z.literal('compile_milestone'),
    projectId: z.string().trim().min(1).max(256),
    milestone: z.string().trim().min(1).max(128).describe('稳定批次标识，同时用作原子批次标识。'),
    path: z.string().min(1).describe('既有知识页的 fs 路径'),
    sources: z.array(z.object({
        title: z.string().trim().min(1).max(150).regex(/^[^/\\]+$/),
        markdown: z.string().min(1), icon: z.string().optional(),
        sourcePath: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
        cells: z.array(z.record(z.string(), z.unknown())).max(30).optional(),
    }).strict()).max(20).optional().describe('在已登记项目中枢下新建资料，自动登记身份及绑定目录。cells 使用 av.set_cells 的字段，省略 rowID。'),
    atoms: FsWriteAtomsSchema.shape.atoms,
    relations: z.array(z.object({ fromId: endpoint, toId: endpoint, kind: z.enum(KNOWLEDGE_RELATION_KINDS), evidence: z.string().trim().min(1).max(16000) }).strict()).max(20).optional(),
    entryUpdates: z.array(z.object({ id, expectedType: z.enum(['p','h','t']), data: z.string().min(1) }).strict()).max(30).optional(),
    progress: ProvenanceRecordEventSchema.omit({ action: true, projectId: true, projectBlockId: true, targetAtomIds: true }).extend({
        occurredAt: z.string().datetime(),
    }).strict().optional().describe('已登记会话的事件。默认指向本批原子。'),
    workstreams: z.array(z.string().trim().min(1)).max(10).optional().describe('需按事件推进的工作线。默认只更新游标。'),
    projections: z.record(z.string(), z.record(z.string(), z.unknown())).optional().describe('工作线名到 advance_projection 正文字段的映射。'),
});

type Data = Record<string, any>;
type Step = { stage: string; requestId?: string; status: string; id?: string; snapshotId?: string };
type Run = (tool: ToolCategory, input: Data) => Promise<Data>;

// 单次占用严格协调器的串行区，逐项复用原动作的校验、权限、写入与回读。
export async function compileMilestone(client: SiYuanClient, perm: PermissionManager, config: ToolConfig,
    raw: Data, ledger: WriteSafetyLedger, signer: WritePreflightSigner, run: Run) {
    const preview = raw.validateOnly === true;
    const requestId = preview ? createFreshUuidV7() : String(raw.requestId || '');
    const action = 'compile_milestone';
    let stages: Step[] = [];
    let saving = false;
    let lastConfirmedStage = 'none';
    let targetIds: string[] = [];
    const argsHash = hashWriteState(stripSafetyFields(raw));
    let baseline: string;
    let resumable = true;
    const save = async (state: 'executing' | 'committed' | 'unknown') => {
        await ledger.record({ tool: 'project', action, requestId, argsHash, state, targetIds,
            result: { stages, lastConfirmedStage, entryHash: baseline, resumable: resumable && state !== 'committed', transactionState: state } });
    };
    try {
        const args = CompileMilestoneSchema.strict().parse(stripSafetyFields(raw));
        const { projectId, path, milestone, sources = [], relations = [], entryUpdates = [], progress, workstreams = [] } = args;
        const previous = preview ? undefined : (await ledger.inspect(requestId, 'project', action, raw)).entry;
        const check = (tool: ToolCategory, operation: string) => {
            if (!config[tool].enabled || config[tool].actions[operation] !== true) throw Error('组件未启用：' + tool + '.' + operation);
        };
        check('timeline', 'create_node');
        check('fs', 'write_atoms');
        if (relations.length) check('fs', 'link_knowledge');
        if (sources.length) {
            check('document','create'); check('block','set_attrs'); check('av','add_rows'); check('av','get');
            if (sources.some(s => s.cells?.length)) check('av','set_cells');
        }
        if (entryUpdates.length) check('block','update');
        if (progress) check('provenance','record_event');
        if (workstreams.length) check('project','advance_projection');
        if (!progress && workstreams.length || new Set(workstreams).size !== workstreams.length
            || Object.keys(args.projections || {}).some(k => !workstreams.includes(k))) throw Error('工作线须唯一、匹配投影并随事件提交。');
        const projections = workstreams.map(workstream => ProjectAdvanceProjectionSchema.parse({
            ...(args.projections?.[workstream] || { cursorOnly: true }), action: 'advance_projection', projectId, workstream,
            eventId: progress!.eventId, occurredAt: progress!.occurredAt,
            sourceWorkstream: workstream !== 'project' && workstream !== progress!.workstream ? progress!.workstream : undefined,
        }));
        const hub = (await readProjectSourceState(client, projectId)).record?.hubBlockId;
        if (!hub) throw Error('项目中枢未登记。');
        const scope = await resolveFsScopePath(client, perm, path, 'write');
        if (scope.type !== 'document' || !perm.canWrite(scope.notebook)) throw Error('知识页不可写。');
        const owner = (await batchGetBlockAttrs(client, [scope.id]))[scope.id];
        if (!owner || ['custom-knowledge-project-id', 'custom-source-project-id', 'custom-provenance-project-id']
            .some(key => owner[key] && owner[key] !== projectId)) throw Error('知识页身份不可核对或属于其他项目。');
        const roots = new Set([hub, scope.id]);
        for (const item of entryUpdates) {
            const access = await ensurePermissionForDocumentId(client, perm, item.id, 'write');
            if (access.denied) throw Error('入口不可写。');
            roots.add(access.context.documentId);
        }
        if (workstreams.length) {
            const pages = await querySQL(client, "SELECT b.id FROM blocks b JOIN attributes a ON b.id=a.block_id WHERE a.name='custom-progress-project-id' AND a.value='" +
                escapeSqlString(projectId) + "' AND b.type='d' AND EXISTS (SELECT 1 FROM attributes r WHERE r.block_id=b.id AND r.name='custom-progress-role' AND r.value='project-progress-page') LIMIT 2") as { id: string }[];
            if (pages.length !== 1) throw Error('项目进度页缺失或不唯一。');
            roots.add(pages[0].id);
        }
        const catalogs = sources.length ? await discoverProjectKnowledgeCatalogs(client, perm, projectId) : [];
        if (sources.length && catalogs.length !== 1) throw Error('归档资料须有唯一项目知识目录。');
        const catalog = catalogs[0];
        if (catalog) {
            const permission = await ensurePermissionForAvId(client, perm, catalog.avId, 'write', { blockID: catalog.catalogBlockId, databaseBlocksOnly: true });
            if (permission.denied || !permission.avData) throw Error('知识目录不存在或不可写。请在思源核实数据库。');
            roots.add(catalog.documentId);
        }
        targetIds = [...roots].sort();
        if (targetIds.length > 20) throw Error('一次恢复点最多覆盖 20 篇既有文档。');
        const hubAccess = await ensurePermissionForDocumentId(client, perm, hub, 'write');
        for (const root of roots) if ((await ensurePermissionForDocumentId(client, perm, root, 'write')).denied) throw Error('恢复范围不可写。');
        if (previous && hashWriteState(previous.targetIds) !== hashWriteState(targetIds)) throw Error('恢复范围已变化，请核对原批次。');
        if (previous?.state === 'committed') return createJsonResult({ action, requestId, ...previous.result, replayed: true, writeExecuted: false });
        if (previous?.result?.resumable === false) throw Error('原阶段执行结果尚未核实，请先按回执核对目标，禁止重复提交。');
        stages = (previous?.result?.stages as Step[]) ?? [];
        lastConfirmedStage = String(previous?.result?.lastConfirmedStage || 'none');
        const atoms = args.atoms.map(a => {
            const owner = a.attrs['custom-knowledge-project-id'];
            if (owner && owner !== projectId) throw Error('新原子的项目与批次不符。');
            return { ...a, attrs: { ...a.attrs, 'custom-knowledge-project-id': projectId } as Record<string,string> };
        });
        const atomIds = atoms.map((a,i) => atomId(scope.id, milestone, i, a.itemKey));
        const resolve = (value: string) => {
            const result = value.startsWith('$') ? atomIds[atoms.findIndex(a => a.itemKey === value.slice(1))] : value;
            if (!result) throw Error('关系端点找不到本批条目键。');
            return result;
        };
        const links = relations.map(r => ({ ...r, fromId: resolve(r.fromId), toId: resolve(r.toId) }));
        const external = [...new Set(links.flatMap(r => [r.fromId, r.toId]).filter(v => !atomIds.includes(v)))];
        for (const value of external) if ((await ensurePermissionForDocumentId(client, perm, value, 'read')).denied) throw Error('关系端点不可读。');
        const attr = external.length ? await batchGetBlockAttrs(client, external) : {};
        atoms.forEach((a,i) => { attr[atomIds[i]] = a.attrs; });
        for (const r of links) {
            const from = attr[r.fromId], to = attr[r.toId];
            if (!from || !to || r.fromId === r.toId || !isKnowledgeRelationDirectionAllowed(r.kind, from['custom-atom-type'], to['custom-atom-type'],
                to['custom-reuse-scope'], to['custom-verification-status'])) throw Error('关系端点或类型不符：' + r.kind);
        }
        const update = { action: 'update', items: entryUpdates.map(item => ({ ...item, dataType: 'markdown' })) };
        const batch = { action: 'write_atoms', path, batchId: milestone, atoms };
        const preflight = async (tool: ToolCategory, input: Data) => {
            const result = await run(tool, { ...input, validateOnly: true });
            if (result.isError || !['ready','no_change'].includes(result.preflightState)) throw Error(tool + '.' + input.action + ' 预检失败：' +
                JSON.stringify(result.failed || result.error || result.message || '缺少凭据').slice(0,700));
            return result;
        };
        const sourceInput = (s: typeof sources[number]) => ({ action: 'create', parentID: hub, notebook: hubAccess.context.notebook,
            title: s.title, markdown: s.markdown, icon: s.icon || '1f4c4' });
        const checkpoint = { action: 'create_node', scope: 'document', documentIds: targetIds, name: '编译前 ' + milestone };
        const entryHash = async () => hashWriteState(await Promise.all(entryUpdates.map(i => getBlockKramdown(client, i.id))));
        const currentEntries = await entryHash();
        if (!previous) {
            if (new Set(sources.map(s => s.title)).size !== sources.length) throw Error('资料标题重复。');
            for (const source of sources) {
                const address = (await getHPathByID(client, hub)) + '/' + source.title;
                if ((await getIDsByHPath(client, address, hubAccess.context.notebook))?.length) throw Error('同名资料已经存在，请先审计归档记录。');
                for (const cell of source.cells || []) AvCellUpdateItemSchema.parse({ ...cell, rowID: hub });
                await preflight('document', sourceInput(source));
            }
            const plan = await preflight('fs', batch);
            if (entryUpdates.length) await preflight('block', update);
            await preflight('timeline', checkpoint);
            if (plan.preflightState === 'no_change' && !links.length && !sources.length && !progress && !entryUpdates.length)
                return createJsonResult({ action, preflightState: 'no_change', ready: false, writeExecuted: false });
            const lease = { tool: 'project' as const, action, argsHash, targetIds, requestId, kernelUrl: client.getBaseUrl() };
            const state = hashWriteState([currentEntries, catalog?.avId, scope.id, plan.plannedIds, plan.existingIds]);
            if (preview) {
                const issued = signer.issue(lease, state);
                return createJsonResult({ action, ready: true, validateOnly: true, preflightState: 'ready', issuedRequestId: requestId,
                    credentials: { requestId, expectedStateHash: issued.credential }, stateHash: issued.credential,
                    leaseExpiresAt: issued.leaseExpiresAt, targetIds, atomIds, relations: links.length, sources: sources.length,
                    deferredChecks: ['实际关系引用','新资料属性与目录行','新事件投影'], writeExecuted: false });
            }
            if (signer.resolve(lease, String(raw.expectedStateHash || raw.expectedHash || '')).fullHash !== state) throw Error('预检凭据失效或内容已变化。');
        }
        if (previous && typeof previous.result?.entryHash !== 'string') throw Error('原入口基线丢失，请人工核查。');
        baseline = previous ? String(previous.result!.entryHash) : currentEntries;
        saving = true;
        const step = async (stage: string, tool: ToolCategory, input: Data) => {
            let row = stages.find(s => s.stage === stage);
            if (row?.status === 'committed' || row?.status === 'no_change') return row;
            let credentials: Data = { requestId: row?.requestId };
            if (row?.requestId) {
                const child = await ledger.lookup(row.requestId);
                if (!child || child.state === 'failed_before_execute') {
                    stages = stages.filter(s => s !== row);
                    row = undefined;
                }
            }
            if (!row) {
                if (stage === 'entries' && await entryHash() !== baseline) throw Error('入口已变化，停止覆盖。');
                if (tool === 'document') {
                    const address = (await getHPathByID(client, hub)) + '/' + input.title;
                    if ((await getIDsByHPath(client, address, hubAccess.context.notebook))?.length) throw Error('发现同名资料，停止重复创建。');
                }
                const plan = await preflight(tool, input);
                if (plan.preflightState === 'no_change') {
                    row = { stage, status: 'no_change' };
                    stages.push(row);
                    lastConfirmedStage = stage;
                    await save('executing');
                    return row;
                }
                if (!plan.credentials?.requestId) throw Error('子步骤缺少提交凭据。');
                credentials = plan.credentials;
                row = { stage, requestId: credentials.requestId, status: 'executing' };
                stages.push(row);
                await save('executing');
            }
            const result = await run(tool, { ...input, ...credentials });
            if (tool === 'fs' && result.transactionState === 'unknown') {
                const observed = await preflight(tool, input);
                const count = input.atoms?.length ?? input.links?.length;
                if (observed.preflightState === 'no_change' && observed.existingIds?.length === count && !observed.failed?.length) {
                    row.status = 'committed';
                    lastConfirmedStage = stage;
                    await save('executing');
                    return row;
                }
            }
            if (result.isError || result.success === false || result.partialFailure || result.partial || result.pendingVerification
                || !['committed','no_change'].includes(result.transactionState)) {
                resumable = tool === 'timeline' || result.writeAttempted === false && result.writeExecuted === false;
                throw Error(stage + ' 未确认，已停止后续步骤。' + JSON.stringify(result.error || result.partialFailure || result.transactionState || '缺少阶段回执').slice(0,500));
            }
            if (tool === 'fs' && (result.bodyUnverifiedIds?.length || result.indexLagIds?.length)) {
                const readback = await preflight(tool, input);
                if (readback.preflightState !== 'no_change') throw Error('原子正文或关系索引未确认，停止投影。');
            }
            if (tool === 'provenance') {
                const event = result.event;
                if (!event?.blockId || !event.verification?.status) throw Error('事件缺少可核对的登记回执。');
                if (event.verification.status !== 'verified') {
                    const expected = [...new Set<string>([...atomIds, ...event.verification.referencedSessionBlockIds])];
                    const refs = await readProvenanceEventReferences(client, new Map([[event.blockId,expected]]));
                    if (!expected.every(key => refs.get(event.blockId)?.has(key))) throw Error('事件引用仍待核验，暂停推进投影。');
                }
                row.id = event.blockId;
            }
            if (tool === 'timeline') {
                if (!result.snapshotId || result.nodes?.length !== targetIds.length) throw Error('恢复点回执不完整。');
                row.snapshotId = result.snapshotId;
            }
            if (tool === 'document') {
                if (!id.safeParse(result.id).success) throw Error('资料文档未回读到标识。');
                row.id = result.id;
            }
            row.status = result.transactionState;
            lastConfirmedStage = stage;
            await save('executing');
            return row;
        };
        await step('checkpoint','timeline',checkpoint);
        const sourceIds: string[] = [];
        for (const [i,s] of sources.entries()) {
            const created = await step('document-' + i,'document',sourceInput(s));
            sourceIds.push(created.id!);
        }
        if (catalog) {
            await step('identity','block',{ action: 'set_attrs', items: sources.map((s,i) => ({ id: sourceIds[i], attrs: {
                'custom-source-project-id': projectId, 'custom-source-role': 'source-document', 'custom-source-path': s.sourcePath,
                ...(s.sha256 && { 'custom-source-hash': s.sha256 }),
            } })) });
            const av = { avID: catalog.avId, blockID: catalog.catalogBlockId };
            await step('catalog','av',{ action: 'add_rows', ...av, blockIDs: sourceIds });
            const view = await ensurePermissionForAvId(client, perm, av.avID, 'read', { blockID: av.blockID, databaseBlocksOnly: true });
            if (view.denied) throw Error('知识目录不可读。');
            const lookup = extractAvRowLookup(view.avData);
            const cells = sources.flatMap((source,i) => {
                const rows = lookup.rows.filter(r => r.sourceBlockID === sourceIds[i]);
                if (rows.length !== 1) throw Error('目录行尚未唯一绑定。');
                return (source.cells || []).map(cell => ({ ...cell, rowID: rows[0].rowID }));
            });
            if (cells.length) await step('cells','av',{ action:'set_cells', ...av, cells });
        }
        const atomStage = await step('atoms','fs',batch);
        // 原子正文可回读时，依赖它的关系端点和事件查询仍可能看不到新块。
        if (atomStage.status === 'committed' && (links.length || progress)) {
            await client.requestWrite('/api/sqlite/flushTransaction', {});
        }
        if (links.length) await step('relations','fs',{ action: 'link_knowledge', path, links });
        if (entryUpdates.length) {
            await step('entries','block',update);
        }
        if (progress) await step('event','provenance',{ ...progress, action:'record_event', projectId, projectBlockId:hub, targetAtomIds:atomIds });
        for (const [i,item] of projections.entries()) await step('projection-' + i,'project',item);
        await save('committed');
        return createJsonResult({ action, requestId, transactionState:'committed', writeExecuted:true, stages, lastConfirmedStage, atomIds, sourceIds });
    } catch (error) {
        if (saving) await save('unknown').catch(() => {});
        return { ...createJsonResult({ action, success: false, ...(preview ? { validateOnly:true, ready:false, preflightState:'blocked' }
            : { requestId, receiptQuery: receiptQuery(requestId), lastConfirmedStage, stages }),
            writeExecuted: saving ? null : false, transactionState: saving ? 'unknown' : 'rejected',
            error: { code: saving ? 'milestone_incomplete' : 'invalid_arguments', message: error instanceof Error ? error.message : String(error) } }), isError:true };
    }
}
