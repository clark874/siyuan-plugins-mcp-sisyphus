import type { SiYuanClient } from '../../api/client';
import { querySQLWithMeta } from '../../api/search';
import { readErratumAcknowledgments } from '../../core/knowledge-prior-art';
import { readKnowledgeErrata, readKnowledgeRelations, readKnowledgeSupersessions } from '../../core/knowledge-relations';
import { readKnowledgeVerificationAxes, VERIFICATION_AXES } from '../../core/knowledge-verification';
import { knowledgeRelationMatrix } from '../../core/knowledge-write-contract';
import type { PermissionManager } from '../../core/permissions';
import type { SearchImpactSchema, SearchKnowledgeSchema } from '../../core/types';
import { redactText } from '../../shared/text-security';
import { escapeSqlString } from '../internal/context';
import { createJsonResult } from '../internal/shared';
import { excludedNotebookCondition } from './atom-metadata';
import { priorArtKeywordTokens } from './result-quality';

const quote = (s: string) => `'${escapeSqlString(s)}'`;
const list = (ids: string[]) => ids.map(quote).join(',');
const blockId = /^\d{14}-[a-z0-9]{7}$/u;
const clean = (s?: string) => s ? redactText(s).content : undefined;
const link = (id: string) => `siyuan://blocks/${id}`;
const attr = (name: string) => `(SELECT a.value FROM attributes a WHERE a.block_id=b.id AND a.name='custom-${name}' LIMIT 1)`;
const project = `coalesce(nullif(${attr('knowledge-project-id')},''),${attr('source-project-id')})`;
const researchKinds = {
    theorem: ['theorem', 'claim', 'result'], proof: ['proof', 'evidence'], algorithm: ['algorithm', 'method', 'recipe', 'process', 'implementation'],
    counterexample: ['counterexample', 'warning', 'constraint', 'boundary'], dataset: ['dataset', 'data'], simulation: ['simulation', 'output', 'evidence'],
};

type ResearchRow = Record<string, string>;
function assets(row: ResearchRow) {
    const files = row.sourcePath ? [{ path: row.sourcePath, sha256: row.sourceHash, range: row.sourceRange }] : [];
    for (const json of [row.artifacts, row.external]) {
        if (!json) continue;
        let entries;
        try { entries = JSON.parse(json); } catch { continue; }
        if (!Array.isArray(entries)) continue;
        for (const item of entries) {
            const path = item?.relativePath ?? item?.absolutePath;
            if (typeof path === 'string' && typeof item.sha256 === 'string') files.push({ path, sha256: item.sha256, range: '' });
        }
    }
    return files;
}

/** 只查思源已登记的原子及路径，不访问任意本地文件，不把匹配结果当成证明。 */
export async function researchKnowledge(client: SiYuanClient, permissions: PermissionManager,
    args: ReturnType<typeof SearchKnowledgeSchema.parse>) {
    if (args.intent === 'relation_matrix') return createJsonResult({
        relations: knowledgeRelationMatrix(), verificationAxes: VERIFICATION_AXES,
        hint: '端点可跨可读文档和项目。fs.link_knowledge 仅写指定的可写承载文档。核验轴由提交者独立登记，不推断证明有效。',
    });
    await permissions.reload();
    const limit = args.pageSize ?? 10;
    const tokens = args.problem ? [...new Set([args.problem, ...priorArtKeywordTokens(args.problem)])].slice(0, 10) : [];
    const text = "lower(coalesce(b.name,'') || ' ' || coalesce(b.alias,'') || ' ' || coalesce(b.content,''))";
    const score = tokens.map(token => `(instr(${text},lower(${quote(token)}))>0)`).join('+') || '1';
    const kinds = args.include && [...new Set(args.include.flatMap(k => researchKinds[k]))];
    const paths = args.paths?.map(prefix => {
        const path = prefix.startsWith('/') ? 'b.path' : 'b.box||b.path';
        const parent = prefix.replace(/\/$/u, '');
        return `((${path}) IN (${list([prefix, parent + '.sy'])}) OR instr(${path},${quote(parent + '/')})=1)`;
    });
    const asset = args.assetPath;
    const predicate = asset
        ? `(sourcePath=${quote(asset)} OR instr(artifacts,${quote(JSON.stringify(asset))})>0 OR instr(external,${quote(JSON.stringify(asset))})>0)
           ${args.projectId ? `AND projectId=${quote(args.projectId)}` : ''}`
        : `projectId<>'' AND projectId<>${quote(args.projectId!)} AND score>0
           AND coalesce(status,'')<>'deprecated' AND coalesce(stale,'') NOT IN ('1','true')
           ${kinds ? `AND atom.value IN (${list(kinds)})` : ''}`;
    const result = await querySQLWithMeta(client, `
        /* research_candidates */ SELECT b.id,b.box,b.root_id,b.name,substr(b.content,1,500) AS preview,
            atom.value AS atomType, ${project} AS projectId, ${score} AS score,
            ${attr('verification-status')} AS status, ${attr('verification-axes')} AS axes, ${attr('verification-stale')} AS stale,
            ${attr('reuse-conditions')} AS conditions, ${attr('reusable-part')} AS reusable, ${attr('non-inheritable')} AS excluded,
            ${attr('source-path')} AS sourcePath, ${attr('source-range')} AS sourceRange, ${attr('source-hash')} AS sourceHash,
            ${attr('verification-artifact-digests')} AS artifacts, ${attr('verification-external-artifact-digests')} AS external
        FROM attributes atom JOIN blocks b ON b.id=atom.block_id
        WHERE atom.name='custom-atom-type' AND atom.value<>'' AND ${predicate}
        AND coalesce(nullif(${attr('source-project-id')},''),projectId) IS projectId
        ${excludedNotebookCondition(permissions, 'b.box')}
        ${args.notebooks?.length ? `AND b.box IN (${list(args.notebooks)})` : ''}
        ${paths?.length ? `AND (${paths.join(' OR ')})` : ''}
        ORDER BY score DESC,b.updated DESC,b.id LIMIT ${limit + 1}
    `);
    const rows = (result.rows as ResearchRow[]).filter(row => blockId.test(row.id) && row.box && permissions.canRead(row.box)
        && (!asset || assets(row).some(item => item.path === asset))).slice(0, limit);
    const ids = rows.map(row => row.id);
    const [changes, corrections, relations] = await Promise.all([
        readKnowledgeSupersessions(client, permissions, ids), readKnowledgeErrata(client, permissions, ids),
        readKnowledgeRelations(client, permissions, ids),
    ]);
    const candidates = rows.map(row => ({
        id: row.id, url: link(row.id), name: clean(row.name), projectId: clean(row.projectId), atomType: clean(row.atomType),
        conclusionExcerpt: clean(row.preview), conditions: clean(row.conditions) ?? null,
        reusablePart: clean(row.reusable) ?? null, nonInheritable: clean(row.excluded) ?? null,
        verificationStatus: clean(row.status) ?? 'unset', verificationAxes: readKnowledgeVerificationAxes(row.axes),
        stale: clean(row.stale), supersededBy: changes.byBlockId[row.id] ?? [],
        errata: corrections.entries.filter(e => e.targetId === row.id),
        registeredFiles: assets(row).map(file => ({ path: clean(file.path), sha256: clean(file.sha256), range: clean(file.range) })),
    }));
    return createJsonResult({
        intent: args.intent, candidates, relations: relations.edges, tokens, dataEgress: false,
        partial: result.kernelTruncated || result.rows.length > limit || changes.hasMore || corrections.hasMore
            || relations.hasMore || relations.hasUnresolvedLegacy,
        hint: '仅为索引候选。分类按原子类型近似筛选。空字段为未登记。文件及核验轴仅反映登记记录。须回读原块、来源和更正，独立核对迁移条件，不能自动继承结论。',
    });
}

// 依赖方向按研究语义解释。支持边从证据指向结论，复用等边从后续成果指向所依赖的前作。
const dependencies = new Set(['reuses', 'active-reuse', 'derived-from', 'extends', 'constrained-by', 'produced-by', 'implements', 'refines', 'supports']);

export async function researchImpact(client: SiYuanClient, permissions: PermissionManager,
    { id, depth = 2, limit = 30 }: ReturnType<typeof SearchImpactSchema.parse>) {
    await permissions.reload();
    const root = await querySQLWithMeta(client, `SELECT b.id,b.box FROM blocks b WHERE b.id=${quote(id)} LIMIT 1`);
    if (!(root.rows as ResearchRow[]).some(row => row.id === id && row.box && permissions.canRead(row.box))) {
        throw new Error('起点缺失或不可读。');
    }
    const levels = new Map([[id, 0]]);
    const edges: Array<{ parent: string; child: string; kind: string; relationBlockId?: string }> = [];
    const related: typeof edges = [];
    const errata = await readKnowledgeErrata(client, permissions, [id]);
    const correctionIds = errata.entries.map(item => item.erratumId);
    let partial = errata.hasMore;
    let frontier = [id];
    for (let level = 1; level <= depth && frontier.length; level++) {
        const result = await readKnowledgeRelations(client, permissions, frontier);
        partial ||= result.hasMore || result.hasUnresolvedLegacy;
        const next: string[] = [];
        for (const { fromId, toId, kind, relationBlockId } of result.edges) {
            const [parent, child] = kind === 'supports' ? [fromId, toId] : [toId, fromId];
            if (!frontier.includes(parent)) continue;
            const edge = { parent, child, kind, relationBlockId };
            if (!dependencies.has(kind)) {
                related.push(edge);
                continue;
            }
            if (!levels.has(child)) {
                if (levels.size > limit) { partial = true; continue; }
                levels.set(child, level);
                next.push(child);
            }
            edges.push(edge);
        }
        frontier = next;
    }
    const mentions = await querySQLWithMeta(client, `
        /* research_mentions */ SELECT DISTINCT b.id,b.box,r.def_block_id AS target
        FROM refs r JOIN blocks b ON b.id=r.block_id
        WHERE r.def_block_id IN (${list([...levels.keys()])}) AND b.id<>r.def_block_id
        AND NOT EXISTS (SELECT 1 FROM attributes a WHERE a.block_id=b.id AND a.name='custom-relation-kind')
        ${excludedNotebookCondition(permissions, 'b.box')} ORDER BY b.id LIMIT ${limit + 1}
    `);
    partial ||= mentions.kernelTruncated || mentions.rows.length > limit;
    for (const row of mentions.rows as ResearchRow[]) {
        if (blockId.test(row.id) && levels.has(row.target) && row.box && permissions.canRead(row.box)) {
            related.push({ parent: row.target, child: row.id, kind: 'mention' });
        }
    }
    const ids = new Set(levels.keys());
    for (const edge of related) {
        if (!ids.has(edge.child) && ids.size > limit) { partial = true; continue; }
        ids.add(edge.child);
        edges.push(edge);
    }
    const details = await querySQLWithMeta(client, `
        /* research_nodes */ SELECT b.id,b.box,b.name,substr(b.content,1,120) AS preview,
            ${project} AS projectId, ${attr('erratum-acked')} AS ack
        FROM blocks b WHERE b.id IN (${list([...ids])}) LIMIT ${ids.size}
    `);
    const nodes = (details.rows as ResearchRow[]).filter(r => ids.has(r.id) && r.box && permissions.canRead(r.box)).map(row => {
        const ack = readErratumAcknowledgments(row.ack) ?? [];
        const acknowledged = correctionIds.filter(key => ack.includes(key));
        const pending = correctionIds.filter(key => !ack.includes(key));
        const level = levels.get(row.id);
        return {
            id: row.id, url: link(row.id), projectId: clean(row.projectId), label: clean(row.name || row.preview) ?? row.id,
            level, role: level === 0 ? 'root' : level === 1 ? 'direct' : level ? 'indirect'
                : related.some(e => e.child === row.id && e.kind !== 'mention') ? 'related' : 'mention',
            ...(correctionIds.length && row.id !== id && !correctionIds.includes(row.id) ? { acknowledged, pending } : {}),
        };
    });
    const visible = new Set(nodes.map(row => row.id));
    if (!visible.has(id)) throw new Error('起点已不可读。');
    const links = edges.filter(edge => visible.has(edge.parent) && visible.has(edge.child));
    const mermaid = ['flowchart LR',
        ...nodes.map(n => `  n${n.id}["${n.label.replace(/[^\p{L}\p{N} ._-]/gu, ' ').slice(0, 44)}"]`),
        ...links.map(e => `  n${e.parent} ${dependencies.has(e.kind) ? '-->' : '-.->'}|${e.kind}| n${e.child}`),
    ].join('\n');
    return createJsonResult({
        nodes, links, mermaid, corrections: errata.entries, depth, limit,
        partial: partial || details.kernelTruncated || nodes.length !== ids.size, depthLimitReached: frontier.length > 0,
        hint: '实线从依据指向受影响成果，虚线只表关联。更正确认按起点的可读勘误 ID 核对。范围仅含本次可读索引与指定层数，未命中不能排除影响。',
    });
}
