import { z } from 'zod';
import { hashWriteState } from '../../core/write-safety-hash';
import type { ManifestArgs, Snapshot } from './paper-manifest';
import type { SiYuanClient } from '../../api/client';
import type { PermissionManager } from '../../core/permissions';
import { querySQLWithMeta } from '../../api/search';
import { ensurePermissionForAvId, extractAvRowLookup } from '../av/handlers';

// 限制只改变证明责任，不能生成新的跨稿复用登记。
export function traceProof(data: Snapshot, roots: Map<string, string>) {
    const visited = new Set(roots.keys());
    const extra = new Map<string, string[]>();
    for (const { fromId, toId, kind } of data.edges) {
        if (kind === 'constrained-by') extra.set(fromId, [...(extra.get(fromId) ?? []), toId]);
    }
    for (const id of visited) {
        for (const p of data.parents.get(id) ?? []) visited.add(p);
        for (const p of extra.get(id) ?? []) visited.add(p);
    }
    const links = data.edges.filter(e => e.kind !== 'inspired-by' &&
        (visited.has(e.fromId) && visited.has(e.toId) ||
         ['refutes','separates','erratum-for','supersedes'].includes(e.kind) && visited.has(e.toId)));
    const ids = new Set([...visited, ...links.flatMap(e => [e.fromId, e.toId])]);
    return {
        restrictionReach: [...visited].filter(id => !roots.has(id)),
        affected: [...ids].filter(id => data.affected.has(id)),
        nodes: [...ids].map(id => {
            const row = data.byId.get(id)!;
            return { id, sourceId: row.sourceId, type: row.atomType, paper: row.primaryPaper, status: row.verificationStatus };
        }), links,
    };
}

export async function inspectMath(client: SiYuanClient, permissions: PermissionManager, data: Snapshot, args: ManifestArgs, tasks?: Set<string>) {
    const rows = data.rows.filter(r => r.workstream === args.auditWorkstream);
    const scope = new Set(rows.map(r => r.id));
    const edges = data.edges.filter(e => scope.has(e.fromId) || scope.has(e.toId));
    const internal = edges.filter(e => scope.has(e.fromId) && scope.has(e.toId));
    const formal = new Set(edges.filter(e => e.kind !== 'inspired-by').flatMap(e => [e.fromId, e.toId]));
    const any = new Set(edges.flatMap(e => [e.fromId, e.toId]));
    const type = (id: string) => data.byId.get(id)?.atomType;
    const incoming = (id: string, kind: string) => edges.some(e => e.kind === kind && e.toId === id);
    const proof = (id: string) => type(id) === 'proof';
    const findings: Record<string, string[]> = {};
    const flag = (k: string, id: string) => (findings[k] ??= []).push(id);
    const statuses = new Map<string, number>();
    const fields = ['conditions','reusable','excluded','axes','symbolDefs','sourceId'] as const;
    const populated = Object.fromEntries(fields.map(k => [k, rows.filter(r => r[k]?.trim()).length]));
    const pairs = new Map<string, string[]>();
    for (const row of rows) {
        const { id, atomType, verificationStatus = 'unknown' } = row;
        statuses.set(verificationStatus, (statuses.get(verificationStatus) ?? 0) + 1);
        if (!any.has(id)) flag('isolated', id);
        else if (!formal.has(id)) flag('onlyInspired', id);
        if (row.stale === 'true') flag('stale', id);
        if (atomType === 'theorem') {
            if (!incoming(id, 'proves') && !edges.some(e => e.fromId === id && e.kind === 'derived-from' && proof(e.toId))) flag('noDirectProof', id);
            if (!edges.some(e => e.fromId === id && ['assumes','constrained-by'].includes(e.kind))) flag('checkConditions', id);
        }
        if (proof(id) && !edges.some(e => e.fromId === id && e.kind === 'proves' || e.toId === id && e.kind === 'derived-from')) flag('unlinkedProof', id);
        if (atomType === 'counterexample' && !incoming(id, 'constrained-by') &&
            !edges.some(e => e.fromId === id && ['refutes','separates','resolves'].includes(e.kind))) flag('checkCounterexample', id);
        if (atomType === 'open_problem' && incoming(id, 'resolves')) flag('checkResolution', id);
        if (incoming(id, 'supersedes') && [...data.parents.values()].some(s => s.has(id))) flag('checkSuperseded', id);
        // 相同前提只提示候选，不推断命题等价。
        if (['theorem','claim','result'].includes(atomType ?? '')) {
            const anchors = [...(data.parents.get(id) ?? [])].filter(i => ['assumption','definition','theorem','proof'].includes(type(i) ?? ''));
            if (row.conditions?.trim()) anchors.push('条件：' + row.conditions.trim());
            for (const key of anchors) pairs.set(key, [...(pairs.get(key) ?? []), id]);
        }
    }
    const active = new Set<string>(), done = new Set<string>();
    const equivalent = new Set(edges.filter(e => e.kind === 'equivalent-to').flatMap(e => [e.fromId+e.toId,e.toId+e.fromId]));
    function visit(id: string) {
        if (active.has(id)) { flag('cycle', id); return; }
        if (done.has(id)) return;
        active.add(id);
        for (const p of data.parents.get(id) ?? []) if (scope.has(p) && !equivalent.has(id+p)) visit(p);
        active.delete(id);
        done.add(id);
    }
    for (const id of scope) visit(id);
    const candidates = [...pairs].filter(([, ids]) => new Set(ids.map(id => data.byId.get(id)?.primaryPaper).filter(Boolean)).size > 1)
        .map(([basis, ids]) => ({ basis, ids }));
    const sourceReview: {id: string; status: string}[] = [];
    if (args.sourceIds?.length) {
        const ids = [...new Set(args.sourceIds)];
        const result = await querySQLWithMeta(client, "SELECT id,box,updated FROM blocks WHERE id IN ('" + ids.join("','") + "') LIMIT 100");
        for (const id of ids) {
            const src = (result.rows as {id:string; box:string; updated:string}[]).find(r => r.id === id && permissions.canRead(r.box));
            const bound = rows.filter(r => r.sourceId === id);
            sourceReview.push({ id, status: !src ? 'unknown' : !bound.length ? 'noDirectBinding' :
                bound.some(r => r.checked && src.updated > r.checked) ? 'sourceNewer' : 'bound' });
        }
    }
    let viewRows = 0;
    if (args.auditAV) {
        const { avID, blockID, column } = args.auditAV;
        const view = await ensurePermissionForAvId(client, permissions, avID, 'read', { blockID, databaseBlocksOnly: true });
        if (view.denied || !view.avData) throw Error('无法读取指定属性视图。');
        type Column = { key: {name:string}; values?: {blockID:string; text?: {content:string}; mSelect?: {content:string}[]}[] };
        const cols = (view.avData as {keyValues: Column[]}).keyValues.filter(c => c.key.name === column);
        if (cols.length !== 1) throw Error('状态列不存在或名称有歧义。');
        const values = new Map(cols[0].values?.map(x => [x.blockID, x.text?.content ?? x.mSelect?.map(m => m.content).join(' ')]));
        for (const row of extractAvRowLookup(view.avData).rows) {
            const id = row.sourceBlockID;
            if (!id || !scope.has(id)) continue;
            viewRows++;
            const label = values.get(row.rowID ?? '');
            if (!label) flag('missingViewStatus', id);
            else if (/已复算|已核验|已验证|复核通过|独立复算|精确证明|原证复核/.test(label) &&
                !['execution-verified','evidence-verified'].includes(data.byId.get(id)?.verificationStatus ?? '')) flag('checkViewStatus', id);
        }
    }
    const all=await reviewDecisions(client, permissions, data, scope, findings,tasks);
    const reviews=all.filter(r=>r.rules.length || data.byId.get(r.id)?.review);
    const queue=tasks?await researchTasks(client,permissions,data,all,tasks):undefined;
    const followUp=reviews.filter(r=>r.state!=='retained' && !tasks?.has(r.id));
    const semanticQueue=tasks && followUp.length
        ? await researchTasks(client,permissions,data,followUp,new Set(followUp.map(r=>r.id))):undefined;
    return { ...(queue && {queue,semanticQueue}), workstream: args.auditWorkstream, atoms: scope.size, relations: internal.length, crossLinks: edges.length - internal.length, statuses: Object.fromEntries(statuses),
        populated, findings, reviews, candidates, sourceReview, viewRows, coverage: data.coverage };
}

const text = z.string().trim().min(1);
const decision = z.object({
    basis: text, reason: text, evidence: text, reviewedAt: z.string().datetime({ offset: true }),
    verdict: z.enum(['retain', 'issue']),
    resolution: z.discriminatedUnion('status', [
        z.object({ status: z.literal('complete'), scope: text }).strict(),
        z.object({ status: z.literal('conditional'), scope: text, conditions: text, remaining: text }).strict(),
        z.object({ status: z.literal('partial'), scope: text, remaining: text }).strict(),
    ]).optional(),
}).strict();

// 只计算三类语义裁决及已有记录。原始提示、核验等级和主报清单保持独立。
async function reviewDecisions(client: SiYuanClient, permissions: PermissionManager, data: Snapshot,
    scope: Set<string>, findings: Record<string,string[]>, tasks?:Set<string>) {
    const kinds = ['checkCounterexample','checkResolution','onlyInspired'];
    const targets = [...scope].filter(id => tasks?.has(id) || data.byId.get(id)?.review || kinds.some(k => findings[k]?.includes(id)));
    const needed = new Set<string>();
    const plans = targets.map(id => {
        const deps = new Set([id]);
        for (const node of deps) {
            for (const p of data.parents.get(node) ?? []) deps.add(p);
            for (const e of data.edges) {
                if (e.fromId === node && e.kind === 'constrained-by') deps.add(e.toId);
                if (e.toId === node && ['refutes','separates','erratum-for','supersedes'].includes(e.kind)) deps.add(e.fromId);
            }
        }
        const links = data.edges.filter(e => deps.has(e.fromId) && deps.has(e.toId) || e.fromId === id || e.toId === id)
            .sort((a,b) => a.relationBlockId.localeCompare(b.relationBlockId));
        const nodes = [...new Set([...deps,...links.flatMap(e => [e.fromId,e.toId])])].sort();
        for (const n of nodes) needed.add(n);
        for (const e of links) needed.add(e.relationBlockId);
        return { id, nodes, links };
    });
    const snapshots = new Map<string,string>();
    const sources = new Set<string>();
    const background = new Map<string,string[]>();
    const metadata = ['source-revision','source-path','source-url','claim-scope','verification-evidence','proof-argument']
        .map((key,i) => `(SELECT value FROM attributes WHERE block_id=b.id AND name='custom-${key}' LIMIT 1) AS m${i}`).join(',');
    const ids = [...needed];
    for (let i = 0; i < ids.length; i += 100) {
        const group = ids.slice(i,i+100).filter(id => /^\d{14}-[a-z0-9]{7}$/.test(id));
        if (!group.length) continue;
        const result = await querySQLWithMeta(client, "SELECT id,box,markdown,"+metadata+" FROM blocks b WHERE id IN ('"+group.join("','")+"') LIMIT 100");
        for (const r of result.rows as {id:string;box:string;markdown:string}[]) {
            if (!permissions.canRead(r.box) || typeof r.markdown !== 'string') continue;
            const src = data.byId.get(r.id)?.sourceId;
            if (src) sources.add(src);
            if (!src && data.byId.has(r.id)) {
                const refs = [...r.markdown.matchAll(/\(\((\d{14}-[a-z0-9]{7})\s+["']背景与原始材料["']\)\)/g)].map(m => m[1]);
                for (const ref of refs) sources.add(ref);
                background.set(r.id,refs);
            }
            // 思源会刷新关系两端的动态锚文本。端点标识、关系理由和静态引文仍参与比较。
            const markdown = data.byId.has(r.id) ? r.markdown :
                r.markdown.replace(/\(\((\d{14}-[a-z0-9]{7}) '[^'\n]*'\)\)/g, '(($1))');
            snapshots.set(r.id, hashWriteState({...r,markdown}));
        }
    }
    const versions = new Map<string,string>();
    const valid = [...sources].filter(id => /^\d{14}-[a-z0-9]{7}$/.test(id));
    for (let i = 0; i < valid.length; i += 100) {
        const result = await querySQLWithMeta(client, "SELECT id,box,updated,hash FROM blocks WHERE id IN ('"+valid.slice(i,i+100).join("','")+"') LIMIT 100");
        for (const r of result.rows as {id:string;box:string;updated:string;hash:string}[]) {
            if (r.updated && permissions.canRead(r.box)) versions.set(r.id,hashWriteState([r.updated,r.hash]));
        }
    }
    return plans.map(({id,nodes,links}) => {
        const rules = kinds.filter(k => findings[k]?.includes(id));
        let incomplete = data.coverage.truncated || data.coverage.incompleteClaims || links.some(e => !snapshots.has(e.relationBlockId));
        const facts = nodes.map(n => {
            const { checked, review, ...row } = data.byId.get(n)!;
            // 不纳入裁决属性和自身更新时间，防止保存即过期。
            if (row.missingSource || data.affected.has(n) || !snapshots.has(n) || row.stale === 'true' ||
                row.sourceId && !versions.has(row.sourceId)) incomplete = true;
            const refs = (background.get(n) ?? []).map(i => versions.get(i));
            if (refs.some(v => !v)) incomplete = true;
            return [row,snapshots.get(n),row.sourceId && versions.get(row.sourceId),refs];
        });
        const basis = incomplete ? undefined : hashWriteState([id,rules,facts,links.map(e => [e,snapshots.get(e.relationBlockId)])]);
        const raw = data.byId.get(id)?.review;
        const entry = {id,rules,basis,incomplete};
        if (!raw) return {...entry,state:'pending'};
        let value: unknown;
        try { value = JSON.parse(raw); } catch { return {...entry,state:'invalid'}; }
        const parsed = decision.safeParse(value);
        if (!parsed.success) return {...entry,state:'invalid'};
        const record = parsed.data;
        if (!basis || basis !== record.basis) return {...entry,state:'recheck'};
        if ((rules.includes('checkResolution') && record.verdict === 'retain') && !record.resolution ||
            record.resolution && (!rules.includes('checkResolution') || record.verdict !== 'retain')) return {...entry,state:'invalid'};
        return {...entry,state:record.verdict === 'issue' ? 'issue' : 'retained',record};
    });
}

const actionText = text.max(1600);
const execution = z.object({
    agent: text.max(128), method: actionText, reason: actionText, evidence: actionText,
    status: z.enum(['working','checked','gap','waiting','issue','redline']),
    next: actionText.optional(),
    evidenceIds: z.array(z.string().regex(/^\d{14}-[a-z0-9]{7}$/)).min(1).max(16),
}).strict();
export const RecordReviewSchema = z.object({
    action: z.literal('record_review'), projectId: text.max(256), auditWorkstream: text.max(256),
    id: z.string().regex(/^\d{14}-[a-z0-9]{7}$/), basis: text, revision: text,
    result: execution, semantic: decision.omit({basis:true,reviewedAt:true}).optional(),
});
const saved = execution.extend({ basis:text, at:text, semantic:decision.optional() }).strict();
const history = z.array(saved);
const progressKey = 'custom-research-reviews';

async function researchTasks(client: SiYuanClient, permissions: PermissionManager, data: Snapshot,
    reviews: Awaited<ReturnType<typeof reviewDecisions>>, ids:Set<string>) {
    const details = new Map<string,{log:string; path:string; evidence:string}>();
    const keys = [...ids].filter(id => /^\d{14}-[a-z0-9]{7}$/.test(id));
    for (let i=0; i<keys.length; i+=100) {
        const part = keys.slice(i,i+100);
        const fields = [progressKey,'custom-source-path','custom-verification-evidence'].map((k,j) =>
            `(SELECT value FROM attributes WHERE block_id=b.id AND name='${k}' LIMIT 1) AS f${j}`);
        const res = await querySQLWithMeta(client, `SELECT b.id,b.box,${fields.join(',')} FROM blocks b WHERE b.id IN ('${part.join("','")}') LIMIT 100`);
        for (const r of res.rows as {id:string;box:string;f0:string;f1:string;f2:string}[]) {
            if (permissions.canRead(r.box)) details.set(r.id,{log:r.f0||'[]',path:r.f1,evidence:r.f2});
        }
    }
    const tasks = reviews.filter(t => ids.has(t.id)).map(t => {
        const row=data.byId.get(t.id)!, info=details.get(t.id);
        const proofIds=data.edges.filter(e=>e.kind==='proves' && e.toId===t.id ||
            e.kind==='derived-from' && e.fromId===t.id && data.byId.get(e.toId)?.atomType==='proof')
            .map(e=>e.kind==='proves'?e.fromId:e.toId);
        const gaps:string[]=[];
        if (!row.sourceId && !info?.path) gaps.push('locate_source');
        if (info?.path && !row.sourceHash) gaps.push('check_file_hash');
        if (row.atomType==='theorem' && !proofIds.length) gaps.push('trace_proof');
        if (row.atomType==='theorem' && !data.edges.some(e=>e.fromId===t.id && ['assumes','constrained-by'].includes(e.kind))) gaps.push('trace_conditions');
        if (row.stale==='true') gaps.push('stale');
        if (!info?.evidence) gaps.push('locate_evidence');
        if (['evidence','result','output','simulation'].includes(row.atomType||'')) gaps.push('reproduce');
        if (row.verificationStatus!=='evidence-verified') gaps.push('check_scope');
        let records;
        try { records=history.parse(JSON.parse(info?.log||'[]')); } catch { records=undefined; }
        const last=records?.[records.length-1];
        const state=!records?'invalid':!info || !t.basis?'incomplete':!last?'ready':
            last.basis!==t.basis?'recheck':last.status;
        return {id:t.id,key:row.theoremKey,type:row.atomType,paper:row.primaryPaper,state,gaps,
            basis:info && records?t.basis:undefined,revision:hashWriteState([info?.log,row.review||'']),
            sourceId:row.sourceId,range:row.sourceRange,hasFile:!!info?.path,proofIds,
            dependencies:[...(data.parents.get(t.id)??[])],semanticState:t.rules.length || row.review?t.state:undefined,
            ...(last && {last}), humanRequired:state==='redline'};
    });
    const counts:Record<string,number>={};
    for (const task of tasks) counts[task.state]=(counts[task.state]??0)+1;
    return {tasks,counts,requested:ids.size,unmatched:[...ids].filter(i=>!tasks.some(t=>t.id===i)),
        actions:{locate_source:'回读正文引用并查登记来源',check_file_hash:'比对权威文件及修订',trace_proof:'定位原证和适用域',
            trace_conditions:'回读假设与限制',stale:'核对来源变化后复审',locate_evidence:'查原证、脚本或输出',
            reproduce:'按原筛选与输入复算',check_scope:'逐项对照结论和证据，禁止自动提级'}};
}

export { history, progressKey };
