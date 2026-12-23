import { z } from 'zod';
import type { SiYuanClient } from '../../api/client';
import { batchGetBlockAttrs, getBlockKramdown } from '../../api/block';
import { getIDsByHPath, getHPathByID } from '../../api/document';
import { querySQL } from '../../api/search';
import type { PermissionManager } from '../../core/permissions';
import type { ToolCategory, ToolConfig } from '../../core/config';
import { AvCellUpdateItemSchema, FsWriteAtomsSchema, ProjectAdvanceProjectionSchema, ProvenanceRecordEventSchema } from '../../core/types';
import { isKnowledgeRelationDirectionAllowed, knowledgeRelationMatrix, KNOWLEDGE_RELATION_KINDS } from '../../core/knowledge-write-contract';
import { readProvenanceEventReferences } from '../../core/provenance';
import { readProjectSourceState } from '../../core/project-sources';
import { createFreshUuidV7, stripSafetyFields, receiptQuery, type WriteSafetyLedger } from '../../core/write-safety-ledger';
import { hashWriteState } from '../../core/write-safety-hash';
import type { WritePreflightSigner } from '../../core/write-preflight-lease';
import { assertUnambiguousMath, atomId, readKnowledgeFsWriteState, singleParagraph } from '../fs/knowledge-write';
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
    relationsPath: z.string().min(1).optional().describe('同项目既有关系页路径，默认写入知识页。'),
    atomView: z.object({ avID: id, blockID: id }).strict().optional().describe('将本批原子绑定到同项目的既有属性视图。'),
    sources: z.array(z.object({
        sourceKey: z.string().trim().min(1).max(128).regex(/^[^$\s]+$/u).optional().describe('批内唯一资料键，不含 $ 前缀。'),
        title: z.string().trim().min(1).max(150).regex(/^[^/\\]+$/),
        markdown: z.string().min(1), icon: z.string().optional(),
        sourcePath: z.string().trim().min(1).max(4096), sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
        cells: z.array(z.record(z.string(), z.unknown())).max(30).optional(),
    }).strict()).max(20).optional().describe('在已登记项目中枢下新建资料，自动登记身份及绑定目录。cells 使用 av.set_cells 的字段，省略 rowID。'),
    atoms: z.array(FsWriteAtomsSchema.shape.atoms.element.extend({
        viewCells: z.record(z.string().min(1), z.string().min(1)).optional().describe('按唯一文本列名填空，只接受空白或相同的旧值。'),
        sourceRef: z.string().trim().max(129).regex(/^\$[^$\s]+$/u).optional().describe('用 $资料键 引用同批新资料。'),
        sourceRange: z.string().trim().min(1).max(4096).optional().describe('资料位置，如第二节或 L12-L18。'),
    })).min(1).max(50),
    relations: z.array(z.object({ fromId: endpoint, toId: endpoint, kind: z.enum(KNOWLEDGE_RELATION_KINDS), evidence: z.string().trim().min(1).max(16000) }).strict()).max(80).optional(),
    entryUpdates: z.array(z.object({ id, expectedType: z.enum(['p','h','t']), data: z.string().min(1) }).strict()).max(30).optional(),
    progress: ProvenanceRecordEventSchema.omit({ action: true, projectId: true, projectBlockId: true, targetAtomIds: true }).extend({
        occurredAt: z.string().datetime(),
    }).strict().optional().describe('已登记会话的事件。指向本批回读的原子和关系。'),
    workstreams: z.array(z.string().trim().min(1)).max(10).optional().describe('需按事件推进的工作线。默认只更新游标。'),
    projections: z.record(z.string(), z.record(z.string(), z.unknown())).optional().describe('工作线名到 advance_projection 正文字段的映射。'),
});

type Data = Record<string, any>;
type Step = { stage: string; requestId?: string; status: string; id?: string; snapshotId?: string; addedIds?: string[]; sessionIds?: string[]; verification?: 'pending' | 'verified' };
type Run = (tool: ToolCategory, input: Data) => Promise<Data>;

// 预检先确定资料下标。文档创建并回读后再填真实块号，不用占位标识参与原子批次哈希。
function prepareMilestoneAtoms({ projectId, sources = [], atoms }: z.infer<typeof CompileMilestoneSchema>) {
    const keys = new Map<string, number>();
    for (const [i, source] of sources.entries()) {
        if (!source.sourceKey) continue;
        if (keys.has(source.sourceKey)) throw Error('资料键重复：' + source.sourceKey);
        keys.set(source.sourceKey, i);
    }
    const bindings = new Map<number, number>();
    const prepared = atoms.map(({ sourceRef, sourceRange, viewCells, ...a }, i) => {
        const attrs = { ...a.attrs };
        const set = (key: string, value: string) => {
            if (attrs[key] !== undefined && attrs[key] !== value) throw Error('原子属性与批次冲突：' + key);
            attrs[key] = value;
        };
        set('custom-knowledge-project-id', projectId);
        if (sourceRange) set('custom-source-range', sourceRange);
        const existing = attrs['custom-source-id'];
        let index = sourceRef ? keys.get(sourceRef.slice(1)) : undefined;
        if (sourceRef && index === undefined) throw Error('找不到本批资料键：' + sourceRef);
        if (sourceRef && existing !== undefined) throw Error('sourceRef 与自填 custom-source-id 冲突。');
        if (existing !== undefined && !id.safeParse(existing).success) throw Error('已有资料的 custom-source-id 无效。');
        if (!sourceRef && sources.length && !existing && !attrs['custom-source-url']) {
            const path = attrs['custom-source-path'];
            const matches = sources.flatMap((s,j) => !path || path === s.sourcePath ? [j] : []);
            if (matches.length > 1 || !matches.length && !path?.trim())
                throw Error('无法唯一匹配同批资料，请用 sourceRef 指定资料键，或提供已有资料的 custom-source-id。');
            index = matches[0];
        }
        if (index !== undefined) {
            const source = sources[index];
            if (attrs['custom-source-url'] && attrs['custom-source-url'] !== source.sourcePath) throw Error('资料地址与 sourceRef 冲突。');
            set('custom-source-path', source.sourcePath);
            if (source.sha256) {
                const hash = attrs['custom-source-hash'];
                if (hash !== undefined && hash.replace(/^sha256:/u, '') !== source.sha256) throw Error('资料摘要与 sourceRef 冲突。');
                attrs['custom-source-hash'] = source.sha256;
            }
            bindings.set(i, index);
        }
        return { ...a, attrs };
    });
    if (new Set(bindings.values()).size !== sources.length) throw Error('每份新资料须至少有一个原子指向，请核对 sourceRef。');
    return { atoms: prepared, bindings };
}

// 只依据真实绑定取行号，行标题、行序及原子 ID 均不能替代行号。
function planAtomView(avData: unknown, atomIds: string[], atoms: z.infer<typeof CompileMilestoneSchema>['atoms']) {
    const columns = (avData as Data)?.keyValues as Data[];
    if (!Array.isArray(columns) || columns.filter(c => c.key?.type === 'block').length !== 1)
        throw Error('无法核对原子视图主键。');
    const { sourceBlockToRowIDs } = extractAvRowLookup(avData);
    const missing: string[] = [];
    const cells: Data[] = [];
    const bindings: string[][] = [];
    for (const [i, atom] of atomIds.entries()) {
        const rows = sourceBlockToRowIDs.get(atom) ?? [];
        if (rows.length > 1) throw Error('原子视图存在重复绑定：' + atom);
        const rowID = rows[0];
        if (!rowID) missing.push(atom);
        const binding = [atom, rowID || ''];
        for (const [name, text] of Object.entries(atoms[i].viewCells ?? {})) {
            const matched = columns.filter(c => c.key?.name === name);
            const { key, values = [] } = matched[0] || {};
            if (matched.length !== 1 || key.type !== 'text' || !key.id || !Array.isArray(values))
                throw Error('原子视图须有唯一可核对的文本列：' + name);
            binding.push(key.id);
            if (!rowID) continue;
            const current = values.filter((v: Data) => (v.blockID || v.itemId || v.itemID || v.rowID) === rowID);
            const saved = current[0]?.text?.content;
            if (current.length > 1 || current.length && (typeof saved !== 'string' || saved.trim() && saved !== text))
                throw Error('原子视图单元格冲突：' + rowID + ' / ' + name);
            if (saved !== text) cells.push({ rowID, columnID: key.id, valueType: 'text', text });
        }
        bindings.push(binding);
    }
    return { missing, cells, bindings };
}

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
    const receipt: Data = {};
    const relationErrors: Data[] = [];
    const save = async (state: 'executing' | 'committed' | 'unknown') => {
        await ledger.record({ tool: 'project', action, requestId, argsHash, state, targetIds,
            result: { ...receipt, stages, lastConfirmedStage, entryHash: baseline, resumable: resumable && state !== 'committed', transactionState: state } });
    };
    try {
        const args = CompileMilestoneSchema.strict().parse(stripSafetyFields(raw));
        const { projectId, path, milestone, sources = [], relations = [], entryUpdates = [], progress, workstreams = [], atomView, relationsPath = path } = args;
        const previous = preview ? undefined : (await ledger.inspect(requestId, 'project', action, raw)).entry;
        if (previous?.result?.eventTargetIds) receipt.eventTargetIds = previous.result.eventTargetIds;
        const check = (tool: ToolCategory, operation: string) => {
            if (!config[tool].enabled || config[tool].actions[operation] !== true) throw Error('组件未启用：' + tool + '.' + operation);
        };
        check('timeline', 'create_node');
        check('fs', 'write_atoms');
        if (relations.length) check('fs', 'link_knowledge');
        if (args.relationsPath && !relations.length) throw Error('指定关系页时须提供关系。');
        const hasCells = args.atoms.some(a => a.viewCells && Object.keys(a.viewCells).length);
        if (hasCells && !atomView) throw Error('指定 viewCells 时须提供 atomView。');
        if (atomView) {
            check('av','get'); check('av','add_rows');
            if (hasCells) check('av','set_cells');
        }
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
        const requireProjectPage = async (key: string) => {
            const { denied, context } = await ensurePermissionForDocumentId(client, perm, key, 'write');
            if (denied) throw Error('关系页或原子视图不可写。');
            const ids = [...new Set([key, context.documentId])];
            const attrs = await batchGetBlockAttrs(client, ids);
            const owners = ids.flatMap(k => ['custom-knowledge-project-id','custom-source-project-id','custom-provenance-project-id','custom-progress-project-id']
                .map(name => attrs[k]?.[name]).filter(Boolean));
            if (owners.some(value => value !== projectId) || !owners.length && context.documentId !== hub && !context.path.split('/').includes(hub))
                throw Error('关系页或原子视图不能确认属于同一项目。');
            roots.add(context.documentId);
        };
        const relationScope = relationsPath === path ? scope : await resolveFsScopePath(client, perm, relationsPath, 'write');
        if (relationScope.type !== 'document') throw Error('关系页须为既有文档。');
        if (relationScope.id !== scope.id) await requireProjectPage(relationScope.id);
        if (atomView) await requireProjectPage(atomView.blockID);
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
        const hubPath = sources.length ? await getHPathByID(client, hub) : '';
        const inHub = async (key: string, title: string) => {
            const found = await getIDsByHPath(client, hubPath + '/' + title, hubAccess.context.notebook);
            return found?.length === 1 && found[0] === key;
        };
        for (const [i, source] of sources.entries()) {
            const key = (previous?.result?.stages as Step[] | undefined)?.find(s => s.stage === 'document-' + i)?.id;
            if (key && (!await inHub(key,source.title) || (await ensurePermissionForDocumentId(client, perm, key, 'read')).denied))
                throw Error('已建资料位置或权限变化，停止续接。');
        }
        if (previous?.state === 'committed') return createJsonResult({ action, requestId, ...previous.result, replayed: true, writeExecuted: false });
        if (previous?.result?.resumable === false) throw Error('原阶段执行结果尚未核实，请先按回执核对目标，禁止重复提交。');
        stages = (previous?.result?.stages as Step[] ?? []).map(row => ({ ...row }));
        lastConfirmedStage = String(previous?.result?.lastConfirmedStage || 'none');
        if (stages.some(row => ['atoms','relations'].includes(row.stage) && row.status !== 'no_change' && !row.addedIds))
            throw Error('原批次缺少写前清单，无法区分存量与新增，请按原回执核查。');
        const { atoms, bindings } = prepareMilestoneAtoms(args);
        const atomIds = atoms.map((a,i) => atomId(scope.id, milestone, i, a.itemKey));
        receipt.atomIds = atomIds;
        const existingSources = new Set(atoms.map(a => a.attrs['custom-source-id']).filter(Boolean));
        for (const key of existingSources) {
            if ((await ensurePermissionForDocumentId(client, perm, key, 'read')).denied) throw Error('已有资料不可读。');
        }
        const resolve = (value: string) => value.startsWith('$')
            ? atomIds[atoms.findIndex(a => a.itemKey === value.slice(1))] : value;
        const links = relations.map(r => ({ ...r, fromId: resolve(r.fromId), toId: resolve(r.toId) }));
        const relationBatch = { action: 'link_knowledge', path: relationsPath, links };
        const readAtomView = async () => {
            const view = await ensurePermissionForAvId(client, perm, atomView!.avID, 'write', { blockID: atomView!.blockID, databaseBlocksOnly: true });
            if (view.denied || !view.avData) throw Error('原子视图未绑定或不可写。');
            return planAtomView(view.avData, atomIds, args.atoms);
        };
        const viewPlan = atomView ? await readAtomView() : undefined;
        const external = [...new Set(links.flatMap(r => [r.fromId, r.toId]).filter(v => v && !atomIds.includes(v)))];
        const readable: string[] = [];
        for (const value of external) {
            const access = await ensurePermissionForDocumentId(client, perm, value, 'read').catch(() => null);
            if (access && !access.denied) readable.push(value);
        }
        const attr = readable.length ? await batchGetBlockAttrs(client, readable) : {};
        atoms.forEach((a,i) => { attr[atomIds[i]] = a.attrs; });
        const relationKeys = new Set<string>();
        for (const [index, r] of links.entries()) {
            const fail = (field: string, message: string) => {
                const { fromId, toId, kind } = relations[index];
                relationErrors.push({ index, field, message, fromId, toId, kind });
            };
            for (const field of ['fromId', 'toId'] as const) {
                if (!r[field]) fail(field, '关系端点找不到本批条目键。');
                else if (!attr[r[field]]) fail(field, '关系端点不可读或缺失。');
            }
            try {
                singleParagraph(r.evidence, 'fs.link_knowledge');
                if (!previous) assertUnambiguousMath(r.evidence);
            } catch (error) {
                fail('evidence', error instanceof Error ? error.message : '关系依据无效。');
            }
            const from = attr[r.fromId], to = attr[r.toId];
            if (!from || !to) continue;
            const key = [r.kind, ...[r.fromId, r.toId].sort()].join(':');
            if (relationKeys.has(key)) fail('kind', '同批关系重复或形成同类二环。');
            relationKeys.add(key);
            if (r.fromId === r.toId) fail('toId', '关系端点不能相同。');
            else if (!isKnowledgeRelationDirectionAllowed(r.kind, from['custom-atom-type'], to['custom-atom-type'],
                to['custom-reuse-scope'], to['custom-verification-status'])) {
                fail('kind', '关系端点或类型不符：' + (from['custom-atom-type'] || '未知') + ' → ' + (to['custom-atom-type'] || '未知'));
            }
        }
        if (relationErrors.length) throw Error('关系预检发现 ' + relationErrors.length + ' 处问题，请按 relations 数组下标核对。');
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
                const address = hubPath + '/' + source.title;
                if ((await getIDsByHPath(client, address, hubAccess.context.notebook))?.length) throw Error('同名资料已经存在，请先审计归档记录。');
                for (const cell of source.cells || []) AvCellUpdateItemSchema.parse({ ...cell, rowID: hub });
                await preflight('document', sourceInput(source));
            }
            const plan = await preflight('fs', batch);
            if ([...bindings.keys()].some(i => !plan.plannedIds.includes(atomIds[i])))
                throw Error('既有原子不能重新绑定到新资料，请核对原批次和条目键。');
            if (entryUpdates.length) await preflight('block', update);
            await preflight('timeline', checkpoint);
            if (plan.preflightState === 'no_change' && !links.length && !sources.length && !progress && !entryUpdates.length && !viewPlan?.missing.length && !viewPlan?.cells.length)
                return createJsonResult({ action, preflightState: 'no_change', ready: false, writeExecuted: false });
            const lease = { tool: 'project' as const, action, argsHash, targetIds, requestId, kernelUrl: client.getBaseUrl() };
            const state = hashWriteState([currentEntries, catalog?.avId, scope.id, plan.plannedIds, plan.existingIds, relationScope.id, viewPlan]);
            if (preview) {
                const issued = signer.issue(lease, state);
                return createJsonResult({ action, ready: true, validateOnly: true, preflightState: 'ready', issuedRequestId: requestId,
                    credentials: { requestId, expectedStateHash: issued.credential }, stateHash: issued.credential,
                    leaseExpiresAt: issued.leaseExpiresAt, targetIds, atomIds, relations: links.length, sources: sources.length,
                    ...(viewPlan && { atomView: { missingRows: viewPlan.missing.length, pendingCellsOnExistingRows: viewPlan.cells.length } }),
                    deferredChecks: ['实际关系引用','新资料属性与目录行','新事件投影'], writeExecuted: false });
            }
            if (signer.resolve(lease, String(raw.expectedStateHash || raw.expectedHash || '')).fullHash !== state) throw Error('预检凭据失效或内容已变化。');
        }
        if (previous && typeof previous.result?.entryHash !== 'string') throw Error('原入口基线丢失，请人工核查。');
        baseline = previous ? String(previous.result!.entryHash) : currentEntries;
        saving = true;
        let writeExecuted = false;
        const inspectBatch = async (row: Step, input: Data) => {
            const { summary } = await readKnowledgeFsWriteState(client, perm, input);
            const expected = row.stage === 'relations' ? relationScope.id : scope.id;
            if (summary.documentId !== expected || summary.failed.length || summary.plannedIds.length
                || summary.existingIds.length !== (input.atoms ?? input.links).length
                || row.addedIds?.some(key => !summary.existingIds.includes(key))) {
                const failed = summary.failed[0];
                throw Error(row.stage + ' 回读未确认，禁止重复追加。' + (failed ? failed.id + ' ' + failed.error : '请核对目标页及稳定块标识。'));
            }
            return summary.existingIds;
        };
        const step = async (stage: string, tool: ToolCategory, input: Data) => {
            let row = stages.find(s => s.stage === stage);
            const reconcile = async (saved: Step) => {
                saved.verification = 'pending';
                const existing = await inspectBatch(saved, input);
                if (stage === 'relations') receipt.relationIds = existing;
                saved.verification = 'verified';
                if (saved.status !== 'no_change') saved.status = 'committed';
                lastConfirmedStage = stage;
                await save('executing');
                return saved;
            };
            const verifyEvent = async (saved: Step) => {
                if (!saved.id || !saved.sessionIds?.length) throw Error('缺少事件或会话标识，暂停推进投影。');
                const expected = [...new Set<string>([...input.targetAtomIds, ...saved.sessionIds])];
                const refs = await readProvenanceEventReferences(client, new Map([[saved.id, expected]]));
                if (!expected.every(key => refs.get(saved.id!)?.has(key))) throw Error('事件引用仍待核验，暂停推进投影。');
                saved.verification = 'verified';
            };
            if (row?.status === 'committed' || row?.status === 'no_change') {
                if (tool === 'fs') return reconcile(row);
                if (tool === 'provenance' && row.verification === 'pending') {
                    const access = row.id && await ensurePermissionForDocumentId(client, perm, row.id, 'read');
                    if (!access || access.denied || access.context.documentId !== hub) throw Error('事件已移出项目或不可读，暂停推进投影。');
                    const event = (await batchGetBlockAttrs(client, [row.id!]))[row.id!];
                    if (event?.['custom-provenance-event-id'] !== input.eventId ||
                        event['custom-provenance-project-id'] !== projectId ||
                        event['custom-progress-workstream'] !== input.workstream ||
                        event['custom-provenance-target-atom-ids'] !== JSON.stringify(input.targetAtomIds))
                        throw Error('事件登记已变化，暂停推进投影。');
                    await verifyEvent(row);
                    lastConfirmedStage = stage;
                    await save('executing');
                }
                return row;
            }
            let credentials: Data = { requestId: row?.requestId };
            if (row?.requestId) {
                const child = await ledger.lookup(row.requestId);
                // 子回执可能已提交而父回执仍在执行。仅做只读对账，不重发追加。
                if (tool === 'fs' && child && child.state !== 'failed_before_execute') {
                    if (child.state === 'committed') row.status = 'committed';
                    return reconcile(row);
                }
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
                if (tool === 'fs' && plan.preflightState === 'ready' && !plan.plannedIds?.length)
                    throw Error('预检未返回新增块清单，停止写入。');
                if (plan.preflightState === 'no_change') {
                    row = { stage, status: 'no_change' };
                    stages.push(row);
                    lastConfirmedStage = stage;
                    await save('executing');
                    return row;
                }
                if (!plan.credentials?.requestId) throw Error('子步骤缺少提交凭据。');
                credentials = plan.credentials;
                row = { stage, requestId: credentials.requestId, status: 'executing',
                    ...(tool === 'fs' && { addedIds: plan.plannedIds }) };
                stages.push(row);
                await save('executing');
            }
            const result = await run(tool, { ...input, ...credentials });
            if (!result.replayed && result.writeExecuted !== false) writeExecuted = true;
            if (tool === 'fs' && ['unknown','committed'].includes(result.transactionState)) {
                if (result.transactionState === 'committed') row.status = 'committed';
                if (stage === 'relations' && !result.replayed) await client.requestWrite('/api/sqlite/flushTransaction', {});
                return reconcile(row);
            }
            if (result.isError || result.success === false || result.partialFailure || result.partial || result.pendingVerification
                || !['committed','no_change'].includes(result.transactionState)) {
                resumable = tool === 'timeline' || result.writeAttempted === false && result.writeExecuted === false;
                throw Error(stage + ' 未确认，已停止后续步骤。' + JSON.stringify(result.error || result.partialFailure || result.transactionState || '缺少阶段回执').slice(0,500));
            }
            if (tool === 'provenance') {
                const event = result.event;
                if (!event?.blockId || !event.verification?.status) throw Error('事件缺少可核对的登记回执。');
                row.id = event.blockId;
                if (event.verification.status !== 'verified') {
                    row.status = result.transactionState;
                    row.verification = 'pending';
                    row.sessionIds = event.verification.referencedSessionBlockIds;
                    await verifyEvent(row);
                }
                row.verification = 'verified';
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
            if (!id.safeParse(created.id).success || sourceIds.includes(created.id!)) throw Error('新资料回执缺少唯一文档标识。');
            sourceIds.push(created.id!);
        }
        receipt.sourceIds = sourceIds;
        const catalogRows = async () => {
            const view = await ensurePermissionForAvId(client, perm, catalog.avId, 'read', { blockID: catalog.catalogBlockId, databaseBlocksOnly: true });
            if (view.denied || !view.avData) throw Error('知识目录不可读。');
            return extractAvRowLookup(view.avData).rows;
        };
        const identities = sources.map((s,i) => ({ id: sourceIds[i], attrs: {
            'custom-source-project-id': projectId, 'custom-source-role': 'source-document', 'custom-source-path': s.sourcePath,
            ...(s.sha256 && { 'custom-source-hash': s.sha256 }),
        } }));
        if (catalog) {
            await step('identity','block',{ action: 'set_attrs', items: identities });
            const av = { avID: catalog.avId, blockID: catalog.catalogBlockId };
            await step('catalog','av',{ action: 'add_rows', ...av, blockIDs: sourceIds });
            const lookup = await catalogRows();
            const cells = sources.flatMap((source,i) => {
                const rows = lookup.filter(r => r.sourceBlockID === sourceIds[i]);
                if (rows.length !== 1) throw Error('目录行尚未唯一绑定。');
                return (source.cells || []).map(cell => ({ ...cell, rowID: rows[0].rowID }));
            });
            if (cells.length) await step('cells','av',{ action:'set_cells', ...av, cells });
        }
        for (const [i, source] of bindings) atoms[i].attrs['custom-source-id'] = sourceIds[source];
        const atomStage = await step('atoms','fs',batch);
        // 原子正文可回读时，依赖它的关系端点和事件查询仍可能看不到新块。
        if (writeExecuted && atomStage.status === 'committed' && (links.length || progress || atomView)) {
            await client.requestWrite('/api/sqlite/flushTransaction', {});
        }
        if (atomView) {
            let plan = await readAtomView();
            if (plan.missing.length) {
                await step('atom-rows','av',{ action:'add_rows', ...atomView, blockIDs:plan.missing });
                plan = await readAtomView();
                if (plan.missing.length) throw Error('原子视图未完成绑定，停止填写单元格。');
            }
            if (plan.cells.length) {
                await step('atom-cells','av',{ action:'set_cells', ...atomView, cells:plan.cells });
                plan = await readAtomView();
                if (plan.missing.length || plan.cells.length) throw Error('原子视图回读未通过，停止投影。');
            }
            receipt.atomView = { ...atomView, verifiedRows: plan.bindings.length, verifiedCells: plan.bindings.reduce((n,b) => n + b.length - 2, 0) };
        }
        const relationStage = links.length ? await step('relations','fs',relationBatch) : undefined;
        if (entryUpdates.length) {
            await step('entries','block',update);
        }
        if (progress) {
            receipt.relationIds ??= relationStage ? await inspectBatch(relationStage, relationBatch) : [];
            const eventTargetIds = [...new Set<string>([...atomIds, ...receipt.relationIds])];
            if (eventTargetIds.length !== atomIds.length + links.length) throw Error('事件目标块重复，停止登记。');
            if (stages.some(row => row.stage === 'event') &&
                hashWriteState(previous?.result?.eventTargetIds ?? atomIds) !== hashWriteState(eventTargetIds))
                throw Error('旧事件目标与本批原子和关系清单不符，请先核对并保留原事件。');
            receipt.eventTargetIds = eventTargetIds;
            await step('event','provenance',{ ...progress, action:'record_event', projectId, projectBlockId:hub, targetAtomIds:eventTargetIds });
        }
        for (const [i,item] of projections.entries()) await step('projection-' + i,'project',item);

        // 只对本次实际新增的稳定块计数。续接时沿用写前保存的清单，不能把已落盘的部分算成存量。
        const verifyBatch = async (row: Step, input: Data) => {
            const added = row.addedIds ?? [];
            const existing = await inspectBatch(row, input);
            return { added, verified: added, existing };
        };
        const checkedAtoms = await verifyBatch(atomStage, batch);
        const checkedLinks = relationStage ? await verifyBatch(relationStage, relationBatch) : { added: [], verified: [], existing: [] };
        if (progress && hashWriteState(receipt.relationIds) !== hashWriteState(checkedLinks.existing))
            throw Error('关系清单与登记事件不一致，停止验收。');
        receipt.relationIds = checkedLinks.existing;
        if (atomView) {
            const view = await readAtomView();
            if (view.missing.length || view.cells.length) throw Error('原子视图最终核对失败。');
        }
        const rows = catalog ? await catalogRows() : [];
        const sourceAttrs = await batchGetBlockAttrs(client, sourceIds);
        const located = new Set<string>();
        const conflicts = new Set<string>();
        for (const [i, source] of identities.entries()) {
            const saved = sourceAttrs[source.id];
            if (!saved) continue;
            if (!await inHub(source.id, sources[i].title)) continue;
            if (Object.entries(source.attrs).some(([key, value]) => saved[key] !== value)) conflicts.add(source.id);
            else if (rows.filter(r => r.sourceBlockID === source.id && r.rowID).length === 1) located.add(source.id);
        }
        const linked = new Set<string>();
        const bound = [...bindings.keys()].map(i => atomIds[i]);
        const savedAtoms = await batchGetBlockAttrs(client, bound);
        for (const [i, source] of bindings) {
            const key = atomIds[i];
            const saved = savedAtoms[key];
            if (!saved) continue;
            if (['custom-source-id','custom-source-path','custom-source-hash','custom-source-range']
                .some(name => saved[name] !== atoms[i].attrs[name])) conflicts.add(key);
            else if (checkedAtoms.verified.includes(key) && located.has(sourceIds[source])) linked.add(key);
        }
        const verifiedAtoms = checkedAtoms.verified.filter(key => !bound.includes(key) || linked.has(key));
        const unverified = sourceIds.length - located.size + checkedAtoms.added.length - verifiedAtoms.length
            + checkedLinks.added.length - checkedLinks.verified.length;
        receipt.delta = {
            sources: { added: sourceIds.length, verified: located.size },
            atoms: { added: checkedAtoms.added.length, verified: verifiedAtoms.length, linkedToNewSources: linked.size },
            relations: { added: checkedLinks.added.length, verified: checkedLinks.verified.length },
            sourceConflicts: conflicts.size, unverified,
            passed: !conflicts.size && !unverified && linked.size === bindings.size,
        };
        if (!receipt.delta.passed) throw Error('阶段新增资料、原子来源或关系未通过回读，请核对差量后以原请求续接。');
        lastConfirmedStage = 'delta';
        await save('committed');
        return createJsonResult({ action, requestId, transactionState:'committed', writeExecuted, stages, lastConfirmedStage, ...receipt });
    } catch (error) {
        if (saving) await save('unknown').catch(() => {});
        return { ...createJsonResult({ action, success: false, ...(preview ? { validateOnly:true, ready:false, preflightState:'blocked' }
            : { requestId, receiptQuery: receiptQuery(requestId), lastConfirmedStage, stages, ...receipt }),
            writeExecuted: saving ? null : false, transactionState: saving ? 'unknown' : 'rejected',
            ...(relationErrors.length ? { relationErrors, allowedDirections: Object.fromEntries(
                [...new Set(relationErrors.map(issue => issue.kind))].map(kind => [kind, knowledgeRelationMatrix()[kind]])) } : {}),
            error: { code: saving ? 'milestone_incomplete' : 'invalid_arguments', message: error instanceof Error ? error.message : String(error) } }), isError:true };
    }
}
