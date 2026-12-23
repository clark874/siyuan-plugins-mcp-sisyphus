import { hashWriteState } from '../../core/write-safety-hash';
import * as blockApi from '../../api/block';
import { inspectMath, traceProof, RecordReviewSchema, history, progressKey } from './proof-review';
import { z } from 'zod';
import type { SiYuanClient } from '../../api/client';
import { escapeSqlString } from '../internal/context';
import { querySQLWithMeta } from '../../api/search';
import type { PermissionManager } from '../../core/permissions';
import { PAPER_KEY, PAPER_BOUNDARIES } from '../../core/knowledge-prior-art';
import { readKnowledgeRelations, type KnowledgeRelation } from '../../core/knowledge-relations';
import { knowledgeDependencyDirection } from '../../core/knowledge-write-contract';
import { readKnowledgeSymbolDefinitions } from '../../core/knowledge-verification';
import { atomProjectCondition, excludedNotebookCondition } from '../search/atom-metadata';

export const PaperManifestSchema = z.object({
    action: z.literal('paper_manifest'),
    projectId: z.string().trim().min(1).max(256),
    paperKey: z.string().trim().regex(PAPER_KEY).optional(),
    paperKeys: z.array(z.string().trim().regex(PAPER_KEY)).min(1).max(100).optional(),
    compact: z.boolean().optional().describe('仅返回逐稿统计、范围、警告和核查队列一页，省略证明图和长正文'),
    taskOffset: z.number().int().nonnegative().optional(),
    taskLimit: z.number().int().min(1).max(50).optional(),
    autonomous: z.boolean().optional().describe('随工作线返回逐项证据任务与复审进度'),
    proof: z.boolean().optional().describe('单列证明责任与限制，保留原披露口径'),
    auditWorkstream: z.string().trim().min(1).max(256).optional(),
    sourceIds: z.array(z.string().regex(/^\d{14}-[a-z0-9]{7}$/)).max(100).optional(),
    auditAV: z.object({ avID: z.string().regex(/^\d{14}-[a-z0-9]{7}$/), blockID: z.string().regex(/^\d{14}-[a-z0-9]{7}$/),
        column: z.string().trim().min(1).max(128) }).optional(),
});

type Claim = { review?: string; sourceHash?: string; sourceRange?: string; missingSource?: boolean; workstream?: string; sourceId?: string; checked?: string; conditions?: string; reusable?: string; excluded?: string; axes?: string; id: string; box: string; atomType?: string; theoremKey?: string; primaryPaper?: string; reusingPapers?: string;
    boundary?: string; symbolDefs?: string; verificationStatus?: string; stale?: string };
type Warning = { rule: string; ids: string[]; value?: string };
const papers = (row: Pick<Claim, 'reusingPapers'>) => row.reusingPapers?.split(';').filter(key => PAPER_KEY.test(key)) ?? [];
const pageSize = 100;

async function readClaims(client: SiYuanClient, permissions: PermissionManager, projectId: string) {
    await permissions.reload();
    const field = (key: string) => `(SELECT a.value FROM attributes a WHERE a.block_id=b.id AND a.name='custom-${key}' LIMIT 1)`;
    const statement = `
        /* paper_manifest */ SELECT DISTINCT b.id,b.box,atom.value AS atomType,
        ${field('theorem-key')} AS theoremKey, ${field('primary-paper')} AS primaryPaper,
        ${field('reusing-papers')} AS reusingPapers, ${field('collision-boundary')} AS boundary,
        ${field('symbol-defs')} AS symbolDefs, ${field('verification-status')} AS verificationStatus,
        ${field('knowledge-workstream')} AS workstream, ${field('source-id')} AS sourceId, b.updated AS checked,
        ${field('reuse-conditions')} AS conditions, ${field('reusable-part')} AS reusable,
        ${field('non-inheritable')} AS excluded, ${field('verification-axes')} AS axes,
        ${field('verification-stale')} AS stale, ${field('math-review')} AS review,
        ${field('source-hash')} AS sourceHash, ${field('source-range')} AS sourceRange
        FROM attributes atom JOIN blocks b ON b.id=atom.block_id
        WHERE atom.name='custom-atom-type' AND trim(atom.value)<>'' AND ${atomProjectCondition(projectId, 'b.id')}
        ${excludedNotebookCondition(permissions, 'b.box')}
        AND NOT EXISTS (SELECT 1 FROM attributes h WHERE h.block_id IN (b.id,b.parent_id,b.root_id)
            AND ((h.name='custom-verification-status' AND h.value='deprecated')
              OR (h.name='custom-progress-role' AND h.value IN ('event','project-progress-page','stage-ledger'))
              OR (h.name='custom-provenance-kind' AND h.value IN ('event','session'))
              OR (h.name='custom-relation-kind' AND trim(h.value)<>'')))
    `;
    const rows: Claim[] = [];
    let partial = false;
    const edges = new Map<string, KnowledgeRelation>();
    const invalid = new Set<string>(), affected = new Set<string>();
    let legacy = false, truncated = false, outside = false;
    // 按原始页末标识推进，权限过滤不能改变游标或导致提前结束。
    let cursor = '';
    for (;;) {
        const after = cursor ? `AND b.id > '${escapeSqlString(cursor)}'` : '';
        const result = await querySQLWithMeta(client, `${statement} ${after} ORDER BY b.id LIMIT ${pageSize}`);
        const page = result.rows as Claim[];
        const last = page.at(-1)?.id;
        if (!last || last <= cursor) {
            partial ||= result.kernelTruncated || page.length > 0;
            break;
        }
        for (const row of page) {
            if (row.box && permissions.canRead(row.box)) rows.push(row);
            else partial = true;
        }
        if (!result.kernelTruncated && page.length < pageSize) break;
        cursor = last;
    }
    const byId = new Map(rows.map(row => [row.id, row]));
    const parents = new Map<string, Set<string>>();
    const add = (child: string, parent: string) => {
        if (!byId.has(child) || !byId.has(parent)) return;
        if (!parents.has(child)) parents.set(child, new Set());
        parents.get(child)!.add(parent);
    };
    // 共用正式关系的读取、方向和两端权限检查。按读取器支持的锚点上限分批。
    const ids = [...byId.keys()];
    for (let i = 0; i < ids.length; i += pageSize) {
        const graph = await readKnowledgeRelations(client, permissions, ids.slice(i, i + pageSize), undefined, 500, e => {
            invalid.add(e.relationBlockId);
            affected.add(e.fromId); affected.add(e.toId);
        });
        legacy ||= graph.hasUnresolvedLegacy;
        truncated ||= graph.hasMore;
        for (const edge of graph.edges) {
            const { kind, fromId, toId } = edge;
            if (!byId.has(fromId) || !byId.has(toId)) {
                outside = true;
                affected.add(fromId); affected.add(toId);
                continue;
            }
            edges.set(edge.relationBlockId, edge);
            if (kind === 'constrained-by') continue;
            const direction = knowledgeDependencyDirection(kind);
            if (direction === 'forward' || direction === 'both') add(toId, fromId);
            if (direction === 'reverse' || direction === 'both') add(fromId, toId);
        }
    }
    const coverage = { incompleteClaims: partial, legacy, truncated, outside, invalidRelations: invalid.size };
    return { rows, byId, parents, edges: [...edges.values()], coverage, affected,
        partial: partial || legacy || truncated || outside || invalid.size > 0 };
}

// 显式主报键与复用登记是事实。依赖路径仅提示需核对披露，不能据此推断已发表或构成重复发表。
function inspectClaims(snapshot: Awaited<ReturnType<typeof readClaims>>, paperKey: string) {
    const { rows, byId, parents } = snapshot;
    const warnings: Warning[] = [];
    const roots = rows.filter(row => row.primaryPaper === paperKey || papers(row).includes(paperKey));
    const seen = new Map(roots.map(row => [row.id, row.id]));
    for (const [child, root] of seen) {
        for (const id of parents.get(child) ?? []) if (!seen.has(id)) seen.set(id, root);
    }
    const reused: Claim[] = [];
    const checked = new Set<string>();
    for (const [id, root] of seen) {
        const row = byId.get(id)!;
        if (row.theoremKey && !checked.has(row.theoremKey)) {
            checked.add(row.theoremKey);
            const claims = rows.filter(other => other.theoremKey === row.theoremKey && other.primaryPaper);
            if (new Set(claims.map(item => item.primaryPaper)).size > 1) {
                warnings.push({ rule: 'duplicate_primary_paper_claim', ids: claims.map(item => item.id), value: row.theoremKey });
            }
        }
        const bounded = row.primaryPaper && PAPER_BOUNDARIES.includes(row.boundary) && row.boundary !== 'exclusive';
        if (row.primaryPaper === paperKey) {
            if (!bounded) for (const value of papers(row)) warnings.push({ rule: 'unbounded_cross_paper_reuse', ids: [id], value });
            continue;
        }
        const registered = papers(row).includes(paperKey);
        if (registered || row.primaryPaper) reused.push(row);
        if ((!registered && row.primaryPaper) || (registered && !bounded)) {
            warnings.push({ rule: 'unbounded_cross_paper_reuse', ids: root === id ? [id] : [root, id], value: paperKey });
        }
    }
    return { roots, seen, reused, warnings };
}

export type Snapshot = Awaited<ReturnType<typeof readClaims>>;
export type ManifestArgs = z.infer<typeof PaperManifestSchema>;
function onePaper(data: Snapshot, args: ManifestArgs & { paperKey: string }) {
    const { roots, seen, reused, warnings } = inspectClaims(data, args.paperKey);
    const describe = (row: Claim) => ({ id: row.id, theoremKey: row.theoremKey, primaryPaper: row.primaryPaper,
        reusingPapers: papers(row), boundary: row.boundary, verificationStatus: row.verificationStatus });
    const symbols = new Map<string, { id: string; definition: string }>();
    for (const id of seen.keys()) {
        const row = data.byId.get(id)!;
        if (row.atomType === 'theorem' && !row.theoremKey) warnings.push({ rule: 'theorem_key_missing', ids: [id] });
        if (!row.primaryPaper) warnings.push({ rule: 'paper_assignment_missing', ids: [id] });
        if (row.stale === 'true' || row.verificationStatus !== 'evidence-verified') warnings.push({ rule: 'paper_evidence_review', ids: [id] });
        try {
            for (const [symbol, definition] of Object.entries(readKnowledgeSymbolDefinitions(row.symbolDefs))) {
                const first = symbols.get(symbol);
                if (!first) symbols.set(symbol, { id, definition });
                else if (first.definition !== definition) warnings.push({ rule: 'symbol_definition_mismatch', ids: [first.id, id], value: symbol });
            }
        } catch { warnings.push({ rule: 'invalid_symbol_definitions', ids: [id] }); }
    }
    if (!roots.length) warnings.push({ rule: 'paper_key_not_found', ids: [] });
    const primaryClaims = roots.filter(row => row.primaryPaper === args.paperKey).map(describe);
    return { action: args.action, projectId: args.projectId, paperKey: args.paperKey,
        coverage: { project: data.coverage, localIssue: !roots.length || [...seen.keys()].some(id => data.affected.has(id)),
            unknownScope: data.coverage.legacy || data.coverage.truncated || data.coverage.incompleteClaims,
            evidencePending: warnings.filter(w => w.rule === 'paper_evidence_review').length },
        ...(args.proof ? { proof: traceProof(data, seen) } : {}), scope: 'readable_project_atoms', partial: data.partial || !roots.length || warnings.some(w => w.rule === 'paper_assignment_missing' || w.rule === 'theorem_key_missing'),
        primaryClaims,
        reusedClaims: reused.filter(row => papers(row).includes(args.paperKey)).map(describe),
        disclosures: [
            ...primaryClaims.filter(row => row.reusingPapers.length).map(row => ({ ...row, registered: true, via: row.id })),
            ...reused.map(row => ({ ...describe(row), registered: papers(row).includes(args.paperKey), via: seen.get(row.id) })),
        ],
        warnings };
}

export async function paperManifest(client: SiYuanClient, permissions: PermissionManager, args: ManifestArgs & { paperKey: string }): Promise<ReturnType<typeof onePaper>>;
export async function paperManifest(client: SiYuanClient, permissions: PermissionManager, args: ManifestArgs, avEnabled?: boolean): Promise<unknown>;
export async function paperManifest(client: SiYuanClient, permissions: PermissionManager, args: ManifestArgs, avEnabled = false) {
    if (!!args.paperKey === !!args.paperKeys) throw Error('paperKey 和 paperKeys 必须且只能指定一项。');
    if ((args.auditAV || args.sourceIds) && !args.auditWorkstream) throw Error('资料和视图对照需要 auditWorkstream。');
    if (args.auditAV && !avEnabled) throw Error('视图读取未启用。');
    const data = await readClaims(client, permissions, args.projectId);
    const keys = [...new Set(args.paperKeys ?? [args.paperKey!])];
    if (args.autonomous && !args.auditWorkstream) throw Error('自主核查须指定 auditWorkstream。');
    if (args.proof || args.autonomous) {
        const ids = [...new Set(data.rows.map(r => r.sourceId).filter((id): id is string => !!id && /^\d{14}-[a-z0-9]{7}$/.test(id)))];
        const readable = new Set<string>();
        for (let i = 0; i < ids.length; i += 100) {
            const result = await querySQLWithMeta(client, "SELECT id,box FROM blocks WHERE id IN ('" + ids.slice(i, i+100).join("','") + "') LIMIT 100");
            for (const row of result.rows as {id:string; box:string}[]) if (row.box && permissions.canRead(row.box)) readable.add(row.id);
        }
        for (const row of data.rows) if (row.sourceId && !readable.has(row.sourceId)) { row.sourceId = undefined; row.missingSource = true; }
    }
    const results = keys.map(paperKey => onePaper(data, { ...args, paperKey }));
    const answer = args.paperKey ? results[0] : { action: args.action, projectId: args.projectId,
        partial: results.some(x => x.partial), papers: results,
        reviewIds: [...new Set(results.flatMap(x => x.warnings.filter(w => w.rule === 'paper_evidence_review').flatMap(w => w.ids)))] };
    const ids=args.autonomous?new Set(results.flatMap(x=>x.warnings.filter(w=>w.rule==='paper_evidence_review').flatMap(w=>w.ids))):undefined;
    const audit = args.auditWorkstream ? await inspectMath(client, permissions, data, args, ids) : undefined;
    if (!args.compact) return audit ? { ...answer, audit } : answer;
    const start = args.taskOffset ?? 0;
    const end = start + (args.taskLimit ?? 10);
    const tasks = [audit?.queue, audit?.semanticQueue].flatMap((q, index) =>
        (q?.tasks ?? []).map(({ id, key, paper, state, gaps, sourceId }) =>
            ({ queue: index ? 'semantic' : 'evidence', id, key, paper, state, gaps, sourceId })));
    return { action: args.action, projectId: args.projectId, compact: true, partial: answer.partial,
        papers: results.map(row => ({
            paperKey: row.paperKey, partial: row.partial, coverage: row.coverage,
            primary: row.primaryClaims.length, reused: row.reusedClaims.length, disclosures: row.disclosures.length,
            warnings: [...new Set(row.warnings.map(w => w.rule))].map(rule =>
                ({ rule, count: row.warnings.filter(w => w.rule === rule).length })),
        })),
        ...(audit && { audit: { workstream: audit.workstream, atoms: audit.atoms, relations: audit.relations,
            coverage: audit.coverage, populated: audit.populated, statuses: audit.statuses,
            evidence: audit.queue?.counts, semantic: audit.semanticQueue?.counts,
            unmatched: (audit.queue?.unmatched.length ?? 0) + (audit.semanticQueue?.unmatched.length ?? 0),
            total: tasks.length, tasks: tasks.slice(start, end), nextTaskOffset: end < tasks.length ? end : null } }),
        detail: '按 nextTaskOffset 续取核查项，完整主张、证据和证明图使用 compact=false。' };
}

export async function lintPaperClaims(client: SiYuanClient, permissions: PermissionManager,
    seeds: { id: string; projectId: string; primaryPaper?: string; reusingPapers?: string }[]) {
    const projects = [...new Set(seeds.map(row => row.projectId).filter(Boolean))];
    const findings: (Warning & { projectId: string })[] = [];
    let complete = projects.length <= 12 && seeds.every(row => row.projectId);
    for (const projectId of projects.slice(0, 12)) {
        const page = seeds.filter(row => row.projectId === projectId);
        const snapshot = await readClaims(client, permissions, projectId);
        if (snapshot.partial || page.some(row => !snapshot.byId.has(row.id))) complete = false;
        const keys = [...new Set(page.flatMap(row => [row.primaryPaper, ...papers(row)]).filter(Boolean))];
        if (keys.length > 100) complete = false;
        const checked = new Set<string>();
        for (const key of keys.slice(0, 100)) {
            for (const warning of inspectClaims(snapshot, key).warnings) {
                const token = JSON.stringify(warning);
                if (checked.has(token) || !page.some(row => warning.ids.includes(row.id))) continue;
                checked.add(token);
                findings.push({ ...warning, projectId });
            }
        }
    }
    return { complete, findings };
}

export async function planResearchReview(client: SiYuanClient, permissions: PermissionManager, raw: Record<string,unknown>) {
    const input=RecordReviewSchema.parse(raw), {id,result,semantic}=input;
    const data=await readClaims(client,permissions,input.projectId);
    const row=data.byId.get(id);
    if (!row || row.workstream!==input.auditWorkstream || !permissions.canWrite(row.box)) throw Error('目标不可写或工作线不匹配。');
    const audit=await inspectMath(client,permissions,data,{action:'paper_manifest',projectId:input.projectId,
        auditWorkstream:input.auditWorkstream},new Set([id]));
    const task=audit.queue?.tasks[0];
    if (!task?.basis || task.basis!==input.basis || task.revision!==input.revision) throw Error('依据或裁决版本不符，重新获取任务。');
    if (result.status!=='checked' && !result.next) throw Error('未完成项须记录下一步。');
    const related=new Set([id,...task.dependencies,...task.proofIds,row.sourceId]);
    for (const e of data.edges) if (e.fromId===id || e.toId===id) related.add(e.fromId).add(e.toId).add(e.relationBlockId);
    if (result.evidenceIds.some(i=>!related.has(i))) throw Error('证据块须为目标、来源或关联证明及关系。');
    const records=await blockApi.getBlockAttrs(client,id);
    const log=records[progressKey] || '[]';
    if(hashWriteState([log,records['custom-math-review']||''])!==input.revision) throw Error('已有新裁决，请重新读取。');
    const previous=history.parse(JSON.parse(log));
    if(semantic) {
        const resolution=audit.findings.checkResolution?.includes(id)===true;
        if (Boolean(semantic.resolution)!==(resolution && semantic.verdict==='retain')) throw Error('解决范围缺失或与问题类型不匹配。');
        if (result.status!==(semantic.verdict==='issue'?'issue':'checked')) throw Error('异常裁决与执行状态不一致。');
    }
    const hash=hashWriteState([input,records['custom-math-review'],log]);
    return {hash,targetIds:[id],summary:{id,previous:previous.length,status:result.status},input,previous,prior:records['custom-math-review']};
}
