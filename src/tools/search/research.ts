import type { SiYuanClient } from '../../api/client';
import { querySQLWithMeta } from '../../api/search';
import { readErratumAcknowledgments } from '../../core/knowledge-prior-art';
import { readKnowledgeErrata, readKnowledgeRelations, readKnowledgeSupersessions } from '../../core/knowledge-relations';
import { readKnowledgeVerificationAxes, VERIFICATION_AXES } from '../../core/knowledge-verification';
import { knowledgeDependencyDirection, knowledgeRelationMatrix } from '../../core/knowledge-write-contract';
import type { PermissionManager } from '../../core/permissions';
import type { SearchImpactSchema, SearchKnowledgeSchema } from '../../core/types';
import { redactText } from '../../shared/text-security';
import { escapeSqlString } from '../internal/context';
import { createJsonResult } from '../internal/shared';
import { excludedNotebookCondition } from './atom-metadata';


const quote = (s: string) => `'${escapeSqlString(s)}'`;
const list = (ids: string[]) => ids.map(quote).join(',');
const blockId = /^\d{14}-[a-z0-9]{7}$/u;
const clean = (s?: string) => s ? redactText(s).content : undefined;
const link = (id: string) => `siyuan://blocks/${id}`;
const attr = (name: string, id = 'b.id') => `(SELECT a.value FROM attributes a WHERE a.block_id=${id} AND a.name='custom-${name}' LIMIT 1)`;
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

// 保留原短语及连续单字组成的术语。按本次可读候选的块频次降低常见词权重。
function researchTerms(problem: string) {
    const terms = new Set([problem.toLowerCase()]);
    const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
    for (const phrase of problem.toLowerCase().split(/[\s，。？！、与和的及]+/u)) {
        if (!phrase) continue;
        if (phrase.length > 1) terms.add(phrase);
        let singles = '';
        const flush = () => {
            if (singles && !/^[多仅一二三各这哪有可为在下能是]+$/u.test(singles)) {
                terms.add(singles);
                if (singles.length > 1 && /^[一二三四五六七八九十0-9]+$/u.test(singles.slice(1))) terms.add(singles[0]);
            }
            singles = '';
        };
        for (const { segment, isWordLike } of segmenter.segment(phrase)) {
            if (isWordLike && segment.length === 1) singles += segment;
            else {
                flush();
                if (isWordLike) terms.add(segment);
            }
        }
        flush();
    }
    return [...terms].slice(0, 14);
}

/** 历史段落只作为待核线索。资料反查仍限定已登记原子。 */
export async function researchKnowledge(client: SiYuanClient, permissions: PermissionManager,
    args: ReturnType<typeof SearchKnowledgeSchema.parse>) {
    if (args.intent === 'relation_matrix') return createJsonResult({
        relations: knowledgeRelationMatrix(), verificationAxes: VERIFICATION_AXES,
        hint: '端点可跨可读文档和项目。fs.link_knowledge 仅写指定的可写承载文档。核验轴由提交者独立登记，不推断证明有效。',
    });
    await permissions.reload();
    const limit = args.pageSize ?? 10;
    const page = args.page ?? 1;
    const tokens = args.problem ? researchTerms(args.problem) : [];
    const text = "lower(coalesce(b.name,'') || ' ' || coalesce(b.alias,'') || ' ' || coalesce(b.content,''))";
    const variants = new Map([['保持','保留'], ['保留','保持']]);
    const hits = tokens.map((term, i) => {
        // 单字术语与后接词之间允许有数词，如“秩压缩”与“秩一压缩”。
        const numeric = term.length === 3 && /^\p{Script=Han}{3}$/u.test(term)
            ? ` OR txt GLOB ${quote('*' + term[0] + '[一二三四五六七八九十0-9]' + term.slice(1) + '*')}` : '';
        const synonym = variants.get(term);
        return `(instr(txt,${quote(term)})>0${numeric}${synonym ? ' OR instr(txt,' + quote(synonym) + ')>0' : ''}) AS hit${i}`;
    });
    const score = tokens.map((term, i) => {
        const weight = i === 0 ? 100 : /^(目标|研究|所需|关系|信息|路径|方向)$/u.test(term) ? 1 : Math.min(6, term.length);
        return `${weight}.0*hit${i}*(1+30.0/(10+sum(hit${i}) OVER ()))`;
    }).join('+') || '1';
    const kinds = args.include && [...new Set(args.include.flatMap(k => researchKinds[k]))];
    const paths = args.paths?.map(prefix => {
        const path = prefix.startsWith('/') ? 'b.path' : 'b.box||b.path';
        const parent = prefix.replace(/\/$/u, '');
        return `((${path}) IN (${list([prefix, parent + '.sy'])}) OR instr(${path},${quote(parent + '/')})=1)`;
    });
    const asset = args.assetPath;
    const restricted = kinds && new Set(args.include).size < Object.keys(researchKinds).length;
    const fields = {
        atomType:'atom-type', workstream:'knowledge-workstream', knowledge:'knowledge-project-id', source:'source-project-id', provenance:'provenance-project-id',
        progress:'progress-project-id', status:'verification-status', axes:'verification-axes', stale:'verification-stale',
        conditions:'reuse-conditions', reusable:'reusable-part', excluded:'non-inheritable', sourcePath:'source-path',
        sourceRange:'source-range', sourceHash:'source-hash', artifacts:'verification-artifact-digests',
        external:'verification-external-artifact-digests', evidence:'verification-evidence',
    };
    const columns = Object.entries(fields).map(([alias,key]) => `max(CASE WHEN name='custom-${key}' THEN nullif(value,'') END) AS ${alias}`);
    const owner = asset ? 'coalesce(m.knowledge,m.source)'
        : "coalesce(m.knowledge,m.source,m.provenance,m.progress,d.knowledge,d.source,d.provenance,d.progress,'')";
    const scope = args.scope ?? 'cross_project';
    const workstream = "coalesce(m.workstream,d.workstream,'')";
    const predicate = asset
        ? `(m.sourcePath=${quote(asset)} OR instr(m.artifacts,${quote(JSON.stringify(asset))})>0 OR instr(m.external,${quote(JSON.stringify(asset))})>0)
           ${args.projectId ? `AND projectId=${quote(args.projectId)}` : ''}`
        : `(${tokens.map((_,i) => 'hit'+i).join(' OR ')}) ${scope === 'all' ? '' : `AND projectId${scope === 'same_project' ? '=' : '<>'}${quote(args.projectId!)}`}
           ${args.excludeWorkstream ? `AND ${workstream}<>${quote(args.excludeWorkstream)}` : ''}
           AND coalesce(m.status,'') NOT IN ('deprecated','retired','superseded','withdrawn') AND coalesce(m.stale,'') NOT IN ('1','true')
           AND b.id NOT IN ignored AND coalesce(b.parent_id,'') NOT IN ignored
           ${restricted ? `AND m.atomType IN (${list(kinds)})` : ''}`;
    const result = await querySQLWithMeta(client, `
        /* research_candidates */ WITH ignored AS MATERIALIZED (
            SELECT block_id FROM attributes WHERE block_id IS NOT NULL AND (name IN ('custom-provenance-event-id','custom-progress-event-id','custom-relation-kind')
                OR (name='custom-progress-role' AND value='event'))
        ), meta AS MATERIALIZED (
            SELECT block_id,${columns.join(',')} FROM attributes WHERE name IN (${list(Object.values(fields).map(k=>'custom-'+k))}) GROUP BY block_id
        ), pool AS (
            SELECT block_id AS id FROM meta WHERE atomType IS NOT NULL
            ${asset || restricted ? '' : `UNION SELECT r.def_block_id FROM refs r JOIN blocks b ON b.id=r.block_id
                WHERE 1=1 ${excludedNotebookCondition(permissions,'b.box')} UNION SELECT id FROM blocks WHERE name<>''`}
        ), corpus AS MATERIALIZED (
            SELECT b.id,${asset ? '1' : text} AS txt FROM pool JOIN blocks b ON b.id=pool.id
            WHERE 1=1
            ${excludedNotebookCondition(permissions, 'b.box')}
            ${args.notebooks?.length ? `AND b.box IN (${list(args.notebooks)})` : ''}
            ${paths?.length ? `AND (${paths.join(' OR ')})` : ''}
        ), terms AS MATERIALIZED (
            SELECT id,${hits.join(',') || '1 AS hit0'} FROM corpus
        ), matches AS (
            SELECT t.*,b.box,b.root_id,b.name,substr(b.content,1,500) AS preview,
                m.atomType,${workstream} AS workstream,${owner} AS projectId, coalesce(m.knowledge,m.source,m.provenance,m.progress) AS explicitProject,
                m.status,m.axes,m.stale,m.conditions,m.reusable,m.excluded,m.sourcePath,m.sourceRange,m.sourceHash,m.artifacts,m.external,
                m.evidence IS NOT NULL AS hasEvidence
            FROM terms t JOIN blocks b ON b.id=t.id LEFT JOIN meta m ON m.block_id=t.id LEFT JOIN meta d ON d.block_id=b.root_id
            WHERE ${predicate}
            AND (m.source IS NULL OR m.source=projectId)
            ${asset ? '' : `AND (m.provenance IS NULL OR m.provenance=projectId) AND (m.progress IS NULL OR m.progress=projectId)`}
        ) SELECT *, (${score}) * CASE WHEN atomType<>'' AND projectId<>'' THEN 1.5+0.15*hasEvidence WHEN projectId<>'' THEN 1.2 ELSE 0.7 END AS score
          FROM matches ORDER BY score DESC,id DESC LIMIT ${limit + 1} OFFSET ${(page-1)*limit}
    `);
    const rows = (result.rows as ResearchRow[]).slice(0,limit).filter(row => blockId.test(row.id) && row.box && permissions.canRead(row.box)
        && (!asset || assets(row).some(item => item.path === asset)));
    const ids = rows.map(row => row.id);
    const [changes, corrections, relations] = await Promise.all([
        readKnowledgeSupersessions(client, permissions, ids), readKnowledgeErrata(client, permissions, ids),
        readKnowledgeRelations(client, permissions, ids),
    ]);
    const candidates = rows.map(row => ({
        id: row.id, url: link(row.id), name: clean(row.name), projectId: clean(row.projectId), atomType: clean(row.atomType), workstream: clean(row.workstream),
        projectBasis: row.explicitProject ? 'block' : row.projectId ? 'inherited' : 'unknown',
        candidateBasis: row.atomType ? 'atom' : 'historical_block', needsVerification: true,
        matchedTerms: tokens.filter((_, i) => Number(row['hit' + i]) === 1),
        conclusionExcerpt: clean(row.preview), conditions: clean(row.conditions) ?? null,
        reusablePart: clean(row.reusable) ?? null, nonInheritable: clean(row.excluded) ?? null,
        verificationStatus: clean(row.status) ?? 'unset', verificationAxes: readKnowledgeVerificationAxes(row.axes),
        stale: clean(row.stale), supersededBy: changes.byBlockId[row.id] ?? [],
        errata: corrections.entries.filter(e => e.targetId === row.id),
        registeredFiles: assets(row).map(file => ({ path: clean(file.path), sha256: clean(file.sha256), range: clean(file.range) })),
    }));
    const hasMore = result.rows.length > limit;
    return createJsonResult({
        pagination: { page, pageSize: limit, hasMore, nextPage: hasMore && page < 10000 ? page + 1 : null },
        ...(!candidates.length && { noMatchReason: result.kernelTruncated ? 'kernel_truncated' : result.rows.length ? 'filtered'
            : page > 1 ? 'page_exhausted' : asset ? 'no_registered_path' : 'no_match_in_readable_scope' }),
        intent: args.intent, ...(!asset && { scope }), candidates, relations: relations.edges, tokens, dataEgress: false,
        partial: result.kernelTruncated || result.rows.length > limit || changes.hasMore || corrections.hasMore
            || relations.hasMore || relations.hasUnresolvedLegacy,
        hint: '仅为索引候选。未限定类别或全选时含旧原子、具名和被引用块。归属未知不能证明跨项目。未命中不代表不存在。空字段为未登记。文件及核验轴仅反映登记记录。须回读原块、来源和更正，独立核对迁移条件，不能自动继承结论。',
    });
}

const restrictions = new Set(['refutes', 'separates', 'constrained-by']);

export async function researchImpact(client: SiYuanClient, permissions: PermissionManager,
    { id, direction = 'downstream', includeKinds, depth = 2, limit = 30 }: ReturnType<typeof SearchImpactSchema.parse>) {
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
    // 两侧分别去重。不能从某个前提折返回另一项依赖该前提的成果。
    const upstream = new Set<string>();
    const downstream = new Set<string>();
    const seen = new Set<string>();
    const sides = [
        { up: false, visited: downstream, frontier: direction === 'upstream' ? [] : [id] },
        { up: true, visited: upstream, frontier: direction === 'downstream' ? [] : [id] },
    ];
    for (let level = 1; level <= depth; level++) {
        const anchors = [...new Set(sides.flatMap(s => s.frontier))];
        if (!anchors.length) break;
        const next = sides.map(() => new Set<string>());
        for (let start = 0; start < anchors.length; start += 100) {
            const result = await readKnowledgeRelations(client, permissions, anchors.slice(start, start + 100), includeKinds, 1000);
            partial ||= result.hasMore || result.hasUnresolvedLegacy;
            for (const { fromId, toId, kind, relationBlockId } of result.edges) {
                const flow = knowledgeDependencyDirection(kind);
                if (flow === 'related') {
                    if (seen.has(relationBlockId)) continue;
                    const [parent, child] = anchors.includes(toId) ? [toId, fromId] : [fromId, toId];
                    if (parent !== toId && !restrictions.has(kind) && !includeKinds) continue;
                    related.push(restrictions.has(kind) ? { parent: fromId, child: toId, kind, relationBlockId }
                        : { parent, child, kind, relationBlockId });
                    seen.add(relationBlockId);
                    continue;
                }
                const [parent, child] = flow === 'reverse' ? [toId, fromId] : [fromId, toId];
                for (const [index, side] of sides.entries()) {
                    let [anchor, target] = side.up ? [child, parent] : [parent, child];
                    if (flow === 'both' && !side.frontier.includes(anchor)) [anchor, target] = [target, anchor];
                    if (!side.frontier.includes(anchor)) continue;
                    if (!levels.has(target)) {
                        if (levels.size > limit) { partial = true; continue; }
                        levels.set(target, level);
                    }
                    if (target !== id && !side.visited.has(target)) {
                        side.visited.add(target);
                        next[index].add(target);
                    }
                    if (!seen.has(relationBlockId)) edges.push({ parent, child, kind, relationBlockId });
                    seen.add(relationBlockId);
                }
            }
        }
        sides.forEach((side, index) => { side.frontier = [...next[index]]; });
    }
    const depthLimitReached = sides.some(side => side.frontier.length > 0);
    const mentions = includeKinds || direction === 'upstream' ? { rows: [], kernelTruncated: false } : await querySQLWithMeta(client, `
        /* research_mentions */ SELECT DISTINCT b.id,b.box,r.def_block_id AS target
        FROM refs r JOIN blocks b ON b.id=r.block_id
        WHERE r.def_block_id IN (${list([id, ...downstream])}) AND b.id<>r.def_block_id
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
        const endpoint = levels.has(edge.parent) ? edge.child : edge.parent;
        if (!ids.has(endpoint) && ids.size > limit) { partial = true; continue; }
        ids.add(endpoint);
        edges.push(edge);
    }
    const details = await querySQLWithMeta(client, `
        /* research_nodes */ SELECT b.id,b.box,b.name,substr(b.content,1,120) AS preview,
            ${project} AS projectId, ${attr('atom-type')} AS atomType, ${attr('erratum-acked')} AS ack,
            EXISTS (SELECT 1 FROM attributes a WHERE a.block_id IN (b.id,b.parent_id)
                AND (a.name IN ('custom-provenance-event-id','custom-progress-event-id')
                OR (a.name='custom-progress-role' AND a.value='event'))) AS isEvent
        FROM blocks b WHERE b.id IN (${list([...ids])}) LIMIT ${ids.size}
    `);
    const nodes = (details.rows as ResearchRow[]).filter(r => ids.has(r.id) && r.box && permissions.canRead(r.box)).map(row => {
        const ack = readErratumAcknowledgments(row.ack) ?? [];
        const acknowledged = correctionIds.filter(key => ack.includes(key));
        const pending = correctionIds.filter(key => !ack.includes(key));
        const level = levels.get(row.id);
        const heading = row.preview?.split(/[　\n]/u)[0]?.trim();
        const readable = heading && /\p{Script=Han}/u.test(heading) && !/\p{Script=Han}/u.test(row.name ?? '');
        const dependency = downstream.has(row.id) && !correctionIds.includes(row.id);
        return {
            id: row.id, url: link(row.id), projectId: clean(row.projectId), label: clean((readable && heading) || row.name || row.preview) ?? row.id,
            level, atomType: clean(row.atomType), role: level === 0 ? 'root' : level === 1 ? 'direct' : level ? 'indirect' : Number(row.isEvent) ? 'event'
                : related.some(e => (e.child === row.id || e.parent === row.id) && e.kind !== 'mention') ? 'related' : 'mention',
            ...(correctionIds.length && dependency ? { acknowledged, pending } : {}),
        };
    });
    const visible = new Set(nodes.map(row => row.id));
    if (!visible.has(id)) throw new Error('起点已不可读。');
    const links = edges.filter(edge => visible.has(edge.parent) && visible.has(edge.child));
    const upstreamIds = [...upstream].filter(key => visible.has(key));
    const upstreamCorrections: typeof errata.entries = [];
    for (let start = 0; start < upstreamIds.length; start += 100) {
        const result = await readKnowledgeErrata(client, permissions, upstreamIds.slice(start, start + 100));
        upstreamCorrections.push(...result.entries);
        partial ||= result.hasMore;
    }
    const linked = nodes.filter(n => blockId.test(n.id));
    const graphLabel = (label: string) => label.replace(/[^\p{L}\p{N} ._-]/gu, ' ').trim().slice(0, 44);
    const mermaid = ['flowchart LR',
        ...nodes.map(n => `  n${n.id}["${graphLabel(n.label) || n.id}"]`),
        ...links.map(e => `  n${e.parent} ${knowledgeDependencyDirection(e.kind) === 'both' ? '<-->' : knowledgeDependencyDirection(e.kind) === 'related' || restrictions.has(e.kind) ? '-.->' : '-->'}|${e.kind}| n${e.child}`),
        ...linked.map(n => `  click n${n.id} "${n.url}"`),
    ].join('\n');
    return createJsonResult({
        sourceIndexMarkdown: linked.map(n => `- [${graphLabel(n.label) || n.id}](${n.url})`).join('\n'),
        nodes, links, mermaid, corrections: errata.entries, direction, depth, limit,
        upstream: upstreamIds, upstreamCorrections, downstream: [...downstream].filter(key => visible.has(key)),
        restrictions: links.filter(e => restrictions.has(e.kind)),
        directDependencies: nodes.filter(n => n.role === 'direct').map(n => n.id),
        indirectDependencies: nodes.filter(n => n.role === 'indirect').map(n => n.id),
        historicalEvents: nodes.filter(n => n.role === 'event').map(n => n.id),
        ordinaryMentions: nodes.filter(n => n.role === 'mention').map(n => n.id),
        pendingScientificReview: nodes.filter(n => n.pending?.length).map(n => n.id),
        partial: partial || details.kernelTruncated || nodes.length !== ids.size, depthLimitReached,
        hint: '实线从依据指向受影响成果，双箭头为等价。虚线标记限制或关联，不证明推导。到达层数上限时可能还有更深节点。更正确认按起点的可读勘误 ID 核对。范围仅含本次可读索引与指定层数，未命中不能排除影响。',
    });
}
