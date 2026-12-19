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

export async function inspectMath(client: SiYuanClient, permissions: PermissionManager, data: Snapshot, args: ManifestArgs) {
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
    return { workstream: args.auditWorkstream, atoms: scope.size, relations: internal.length, crossLinks: edges.length - internal.length, statuses: Object.fromEntries(statuses),
        populated, findings, candidates, sourceReview, viewRows, coverage: data.coverage };
}
