import type { SiYuanClient } from '../api/client';
import { querySQL, querySQLWithMeta } from '../api/search';
import { escapeSqlString, resolveDocumentContextById } from '../tools/internal/context';
import { batchGetBlockAttrs } from '../api/block';
import type { PermissionManager } from './permissions';
import {
    describeKnowledgeRelationPairs, isKnowledgeRelationDirectionAllowed, isKnowledgeRelationKind, KNOWLEDGE_RELATION_KINDS,
} from './knowledge-write-contract';

const FROM = 'custom-relation-from-id';
const TO = 'custom-relation-to-id';
const KIND = 'custom-relation-kind';
const STATUS = 'custom-relation-status';
const BLOCK_ID = /^\d{14}-[a-z0-9]{7}$/;
const EDGE_LIMIT = 50;
const ANCHOR_LIMIT = 100;
const SUCCESSION_DEPTH_LIMIT = 32;
const SUCCESSION_VISIT_LIMIT = 1000;

export interface KnowledgeRelation {
    relationBlockId: string;
    kind: string;
    fromId: string;
    toId: string;
}

interface RelationEndpoints {
    kind: typeof KNOWLEDGE_RELATION_KINDS[number];
    fromId: string;
    toId: string;
}

interface RelationEndpointRow {
    id: string;
    box: string;
    atom_type?: string;
    reuse_scope?: string;
    verification_status?: string;
}

const sql = (value: string) => `'${escapeSqlString(value)}'`;
const sqlList = (values: string[]) => values.map(sql).join(',');
const hasKey = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

function readableBoxes(permMgr: PermissionManager, columns: string[]): string {
    const denied = typeof permMgr.getAll === 'function'
        ? Object.entries(permMgr.getAll()).filter(([, permission]) => permission === 'none').map(([box]) => box)
        : [];
    return denied.length > 0 ? columns.map(column => `AND ${column} NOT IN (${sqlList(denied)})`).join('\n') : '';
}

function explicitEndpoints(attrs: Record<string, string>): RelationEndpoints | undefined {
    const fromId = attrs[FROM];
    const toId = attrs[TO];
    const kind = attrs[KIND];
    if (!fromId || !toId || fromId === toId || !BLOCK_ID.test(fromId) || !BLOCK_ID.test(toId)
        || !kind || !isKnowledgeRelationKind(kind)) return undefined;
    return { fromId, toId, kind };
}

export async function validateKnowledgeRelationMutation(
    client: SiYuanClient,
    permMgr: PermissionManager,
    id: string,
    attrs: Record<string, string>,
    current: Record<string, string>,
    pendingAttrs: ReadonlyMap<string, Record<string, string>>,
    newRelationNotebook?: string,
    newRelationIds?: ReadonlySet<string>,
    observedRelationNotebook?: string,
): Promise<string | undefined> {
    if (![FROM, TO, KIND, STATUS].some(key => hasKey(attrs, key))) return undefined;
    const next = { ...current, ...attrs };
    if (![FROM, TO, STATUS].some(key => hasKey(attrs, key)) && !current[FROM] && !current[TO]
        && current[KIND] && current[KIND] === next[KIND]) return undefined;

    const endpoints = explicitEndpoints(next);
    if (!endpoints || endpoints.fromId === id || endpoints.toId === id) {
        throw new Error('知识关系须设置有效的关系类型和两个不同的原子端点。');
    }
    if (next[STATUS] && next[STATUS] !== 'active' && next[STATUS] !== 'retired') {
        throw new Error('知识关系状态须为 active 或 retired。');
    }
    const { kind, fromId, toId } = endpoints;
    await permMgr.reload();
    const rows = await querySQL(client, `
        SELECT b.id, b.box, atom.value AS atom_type, scope.value AS reuse_scope, verified.value AS verification_status FROM blocks b
        LEFT JOIN attributes atom ON atom.block_id=b.id AND atom.name='custom-atom-type'
        LEFT JOIN attributes scope ON scope.block_id=b.id AND scope.name='custom-reuse-scope'
        LEFT JOIN attributes verified ON verified.block_id=b.id AND verified.name='custom-verification-status'
        WHERE b.id IN (${sqlList([id, fromId, toId])}) LIMIT 3
    `) as RelationEndpointRow[];
    const relation = rows.find(row => row.id === id);
    const relationBox = relation?.box ?? newRelationNotebook ?? observedRelationNotebook;
    if (!relationBox || !permMgr.canWrite(relationBox)) {
        throw new Error('知识关系块缺失或不可写。');
    }
    if (next[STATUS] === 'retired') {
        if ([FROM, TO, KIND].some(key => next[key] !== current[key])) {
            throw new Error('退出知识关系时须保留现有端点及类型。');
        }
        return undefined;
    }
    let from = rows.find(row => row.id === fromId);
    let to = rows.find(row => row.id === toId);
    if (newRelationNotebook !== undefined) {
        // 刚写入的原子已在实时块树中可读，SQL 索引可能尚未出现。
        const endpoints = await Promise.all([fromId, toId].map(targetId => resolveDocumentContextById(client, targetId)
            .catch(() => null)));
        if (endpoints.some(endpoint => !endpoint?.notebook || !permMgr.canRead(endpoint.notebook))) {
            throw new Error('知识关系的端点缺失或不可读。');
        }
        const live = await batchGetBlockAttrs(client, [fromId, toId]);
        [from, to] = [fromId, toId].map((targetId, index) => ({
            id: targetId,
            box: endpoints[index]!.notebook,
            atom_type: live?.[targetId]?.['custom-atom-type'],
            reuse_scope: live?.[targetId]?.['custom-reuse-scope'],
            verification_status: live?.[targetId]?.['custom-verification-status'],
        }));
    }
    if (!from?.box || !to?.box || !permMgr.canRead(from.box) || !permMgr.canRead(to.box)) {
        throw new Error('知识关系的端点缺失或不可读。');
    }
    const fromType = pendingAttrs.get(fromId)?.['custom-atom-type'] ?? from.atom_type ?? '';
    const toType = pendingAttrs.get(toId)?.['custom-atom-type'] ?? to.atom_type ?? '';
    const toScope = pendingAttrs.get(toId)?.['custom-reuse-scope'] ?? to.reuse_scope;
    const toStatus = pendingAttrs.get(toId)?.['custom-verification-status'] ?? to.verification_status;
    if (!isKnowledgeRelationDirectionAllowed(kind, fromType, toType, toScope, toStatus)) {
        throw Object.assign(new Error('知识关系类型与端点原子类型或方向不符，或目标未满足核验状态要求。'), {
            fromAtomType: fromType || null, toAtomType: toType || null,
            toVerificationStatus: toStatus || null, allowedEndpointPairs: describeKnowledgeRelationPairs(kind),
        });
    }
    const duplicates = await querySQL(client, `
        SELECT b.id, b.box, source.value AS originId FROM attributes source JOIN blocks b ON b.id=source.block_id
        JOIN attributes target ON target.block_id=b.id AND target.name=${sql(TO)}
        JOIN attributes kind ON kind.block_id=b.id AND kind.name=${sql(KIND)} AND kind.value=${sql(kind)}
        WHERE source.name=${sql(FROM)} AND b.id<>${sql(id)}
        AND ((source.value=${sql(fromId)} AND target.value=${sql(toId)})
          OR (source.value=${sql(toId)} AND target.value=${sql(fromId)}))
        AND NOT EXISTS (SELECT 1 FROM attributes status WHERE status.block_id=b.id AND status.name=${sql(STATUS)} AND status.value='retired')
        ${readableBoxes(permMgr, ['b.box'])} LIMIT 50
    `) as Array<{ id: string; box: string; originId?: string }>;
    const readableDuplicates = duplicates.filter(row => row.box && permMgr.canRead(row.box));
    if (readableDuplicates.some(row => row.originId === toId)
        || [...pendingAttrs].some(([otherId, requested]) => otherId !== id && requested[KIND] === kind && requested[FROM] === toId
            && requested[TO] === fromId && requested[STATUS] !== 'retired')) {
        throw new Error('同一关系类型的相反方向已存在或同时提交，形成二环，未写入。');
    }
    if (readableDuplicates.length > 0) {
        throw new Error('已存在相同端点和类型的知识关系。请复用既有关系块。');
    }
    if (kind === 'supersedes') {
        const pendingRows: string[] = [];
        const newEdges: string[] = [];
        for (const [pendingId, requested] of pendingAttrs) {
            if (pendingId === id || ![KIND, FROM, TO, STATUS].some(key => hasKey(requested, key))) continue;
            if (newRelationIds?.has(pendingId)) {
                const edge = explicitEndpoints(requested);
                if (edge?.kind === 'supersedes' && requested[STATUS] !== 'retired') {
                    newEdges.push(`SELECT ${sql(edge.fromId)},${sql(edge.toId)}`);
                }
                continue;
            }
            pendingRows.push(`SELECT ${sql(pendingId)},${[KIND, FROM, TO, STATUS]
                .map(key => hasKey(requested, key) ? sql(requested[key]) : 'NULL').join(',')}`);
        }
        const cycle = await querySQL(client, `
            WITH RECURSIVE pending(block_id,kind,from_id,to_id,status) AS (
                ${pendingRows.length ? pendingRows.join('\nUNION ALL\n') : 'SELECT NULL,NULL,NULL,NULL,NULL WHERE 0'}
            ), succession(from_id,to_id) AS (
                SELECT DISTINCT origin.id,destination.id FROM (
                    SELECT block_id FROM attributes WHERE name=${sql(KIND)} AND value='supersedes'
                    UNION SELECT block_id FROM pending
                ) candidates JOIN blocks edge ON edge.id=candidates.block_id
                LEFT JOIN pending ON pending.block_id=edge.id
                LEFT JOIN attributes kind ON kind.block_id=edge.id AND kind.name=${sql(KIND)}
                LEFT JOIN attributes source ON source.block_id=edge.id AND source.name=${sql(FROM)}
                LEFT JOIN attributes target ON target.block_id=edge.id AND target.name=${sql(TO)}
                LEFT JOIN attributes status ON status.block_id=edge.id AND status.name=${sql(STATUS)}
                JOIN blocks origin ON origin.id=COALESCE(pending.from_id,source.value)
                JOIN blocks destination ON destination.id=COALESCE(pending.to_id,target.value)
                WHERE edge.id<>${sql(id)} AND COALESCE(pending.kind,kind.value)='supersedes'
                AND COALESCE(pending.status,status.value,'active')<>'retired'
                AND EXISTS (SELECT 1 FROM refs WHERE block_id=edge.id AND def_block_id=origin.id)
                AND EXISTS (SELECT 1 FROM refs WHERE block_id=edge.id AND def_block_id=destination.id)
                ${readableBoxes(permMgr, ['edge.box', 'origin.box', 'destination.box'])}
                ${newEdges.length ? `UNION ${newEdges.join('\nUNION\n')}` : ''}
            ), reached(id,depth) AS (
                SELECT ${sql(toId)},0
                UNION SELECT succession.to_id,reached.depth+1 FROM reached
                JOIN succession ON succession.from_id=reached.id WHERE reached.depth<${SUCCESSION_DEPTH_LIMIT}
                LIMIT ${SUCCESSION_VISIT_LIMIT + 1}
            )
            SELECT id,depth FROM reached WHERE id=${sql(fromId)} OR depth=${SUCCESSION_DEPTH_LIMIT}
                OR (SELECT COUNT(*) FROM reached)>${SUCCESSION_VISIT_LIMIT} LIMIT 1
        `) as Array<{ id: string; depth: number }>;
        if (cycle.some(row => row.id === fromId)) throw new Error('接替关系会形成循环，请核对现行版本与关系方向。');
        if (cycle.length) throw new Error('接替链达到本次核验窗口，无法完整排除循环；未写入。');
    }
    // 新关系准备阶段只验证端点，提交后须沿原规则核对真实引用。
    if (newRelationNotebook === undefined) {
        const refs = await querySQL(client, `SELECT DISTINCT def_block_id FROM refs WHERE block_id=${sql(id)}
            AND def_block_id IN (${sqlList([fromId, toId])}) LIMIT 2`) as Array<{ def_block_id: string }>;
        if (!refs.some(ref => ref.def_block_id === fromId) || !refs.some(ref => ref.def_block_id === toId)) {
            throw Object.assign(new Error('关系块的真实引用尚未确认两个端点。请核对正文和引用索引后重试预检。'), { code: 'index_lag' });
        }
    }

    return `${fromId}/${kind}/${toId}`;
}

interface RelationRow {
    relation_id: string;
    relation_box: string;
    kind: string;
    from_id: string;
    from_box: string;
    from_type: string;
    to_id: string;
    to_box: string;
    to_type: string;
    to_scope?: string;
    to_status?: string;
}

/** 用明确端点读取一跳关系。没有端点的旧记录仅标记为待核对。 */
export async function readKnowledgeRelations(client: SiYuanClient, permMgr: PermissionManager, ids: string[], kind?: typeof KNOWLEDGE_RELATION_KINDS[number] | typeof KNOWLEDGE_RELATION_KINDS[number][], edgeLimit = EDGE_LIMIT, onInvalid?: (edge: KnowledgeRelation) => void) {
    const anchors = [...new Set(ids.filter(id => BLOCK_ID.test(id)))];
    const edges: KnowledgeRelation[] = [];
    if (anchors.length === 0) return { edges, hasMore: false, hasUnresolvedLegacy: false };
    await permMgr.reload();
    const scopedAnchors = new Set(anchors.slice(0, ANCHOR_LIMIT));
    const scopedIds = sqlList([...scopedAnchors]);
    const selected: string[] = !kind ? [...KNOWLEDGE_RELATION_KINDS] : Array.isArray(kind) ? kind : [kind];
    const kinds = sqlList(selected);
    const result = await querySQLWithMeta(client, `
        SELECT DISTINCT edge.id AS relation_id, edge.box AS relation_box, kind.value AS kind,
            origin.id AS from_id, origin.box AS from_box, originAtom.value AS from_type,
            destination.id AS to_id, destination.box AS to_box, destinationAtom.value AS to_type,
            scope.value AS to_scope, verified.value AS to_status
        FROM attributes anchor JOIN blocks edge ON edge.id=anchor.block_id
        JOIN attributes kind ON kind.block_id=edge.id AND kind.name=${sql(KIND)}
        JOIN attributes source ON source.block_id=edge.id AND source.name=${sql(FROM)}
        JOIN attributes target ON target.block_id=edge.id AND target.name=${sql(TO)}
        JOIN blocks origin ON origin.id=source.value
        JOIN blocks destination ON destination.id=target.value
        JOIN attributes originAtom ON originAtom.block_id=origin.id AND originAtom.name='custom-atom-type'
        JOIN attributes destinationAtom ON destinationAtom.block_id=destination.id AND destinationAtom.name='custom-atom-type'
        LEFT JOIN attributes scope ON scope.block_id=destination.id AND scope.name='custom-reuse-scope'
        LEFT JOIN attributes verified ON verified.block_id=destination.id AND verified.name='custom-verification-status'
        WHERE anchor.name IN (${sqlList([FROM, TO])}) AND anchor.value IN (${scopedIds})
        AND origin.id<>destination.id AND edge.id<>origin.id AND edge.id<>destination.id
        AND kind.value IN (${kinds})
        AND NOT EXISTS (SELECT 1 FROM attributes status WHERE status.block_id=edge.id AND status.name=${sql(STATUS)} AND status.value='retired')
        AND EXISTS (SELECT 1 FROM refs WHERE block_id=edge.id AND def_block_id=origin.id)
        AND EXISTS (SELECT 1 FROM refs WHERE block_id=edge.id AND def_block_id=destination.id)
        ${readableBoxes(permMgr, ['edge.box', 'origin.box', 'destination.box'])}
        ORDER BY edge.id LIMIT ${edgeLimit + 1}
    `);
    const found = new Set<string>();
    for (const row of result.rows as RelationRow[]) {
        if (![row.relation_box, row.from_box, row.to_box].every(box => box && permMgr.canRead(box))) continue;
        if (![row.relation_id, row.from_id, row.to_id].every(id => BLOCK_ID.test(id))
            || (!scopedAnchors.has(row.from_id) && !scopedAnchors.has(row.to_id))) continue;
        if (!selected.includes(row.kind) || !isKnowledgeRelationDirectionAllowed(row.kind, row.from_type, row.to_type, row.to_scope, row.to_status)) {
            onInvalid?.({ relationBlockId: row.relation_id, kind: row.kind, fromId: row.from_id, toId: row.to_id });
            continue;
        }
        const key = `${row.from_id}/${row.kind}/${row.to_id}`;
        if (found.has(key)) continue;
        found.add(key);
        if (edges.length < edgeLimit) edges.push({ relationBlockId: row.relation_id, kind: row.kind, fromId: row.from_id, toId: row.to_id });
    }

    const legacy = await querySQL(client, `
        SELECT edge.box AS relation_box, target.box AS target_box
        FROM refs r JOIN blocks edge ON edge.id=r.block_id JOIN blocks target ON target.id=r.def_block_id
        JOIN attributes kind ON kind.block_id=edge.id AND kind.name=${sql(KIND)}
        WHERE r.def_block_id IN (${scopedIds}) AND kind.value IN (${kinds})
        AND (NOT EXISTS (SELECT 1 FROM attributes a WHERE a.block_id=edge.id AND a.name=${sql(FROM)} AND a.value<>'')
            OR NOT EXISTS (SELECT 1 FROM attributes a WHERE a.block_id=edge.id AND a.name=${sql(TO)} AND a.value<>''))
        AND NOT EXISTS (SELECT 1 FROM attributes status WHERE status.block_id=edge.id AND status.name=${sql(STATUS)} AND status.value='retired')
        ${readableBoxes(permMgr, ['edge.box', 'target.box'])} LIMIT 1
    `) as Array<{ relation_box: string; target_box: string }>;
    return {
        edges,
        hasMore: anchors.length > ANCHOR_LIMIT || result.kernelTruncated || result.rows.length > edgeLimit,
        hasUnresolvedLegacy: legacy.some(row => row.relation_box && row.target_box
            && permMgr.canRead(row.relation_box) && permMgr.canRead(row.target_box)),
    };
}

/** 正向披露当前块的勘误。只有勘误、目标与关系自身均可读时才返回。 */
export async function readKnowledgeErrata(client: SiYuanClient, permMgr: PermissionManager, ids: string[]) {
    const anchors = [...new Set(ids.filter(id => BLOCK_ID.test(id)))];
    const entries: Array<{ erratumId: string; targetId: string; relationBlockId?: string }> = [];
    if (!anchors.length) return { entries, hasMore: false };
    const scope = new Set(anchors.slice(0, ANCHOR_LIMIT));
    const [relationships, marked] = await Promise.all([
        readKnowledgeRelations(client, permMgr, [...scope], 'erratum-for'),
        (async () => {
            await permMgr.reload();
            return querySQLWithMeta(client, `
                /* knowledge_erratum_markers */ SELECT DISTINCT target.id AS target_id, target.box AS target_box,
                    erratum.id AS erratum_id, erratum.box AS erratum_box
                FROM attributes marker JOIN blocks target ON target.id=marker.block_id
                JOIN blocks erratum ON erratum.id=marker.value
                JOIN attributes atom ON atom.block_id=erratum.id AND atom.name='custom-atom-type'
                WHERE marker.name='custom-erratum-id' AND target.id IN (${sqlList([...scope])})
                AND target.id<>erratum.id AND atom.value IN ('warning','evidence')
                ${readableBoxes(permMgr, ['target.box', 'erratum.box'])}
                ORDER BY target.id,erratum.id LIMIT ${EDGE_LIMIT + 1}
            `);
        })(),
    ]);
    const seen = new Set<string>();
    for (const edge of relationships.edges) {
        if (!scope.has(edge.toId)) continue;
        seen.add(`${edge.toId}/${edge.fromId}`);
        entries.push({ erratumId: edge.fromId, targetId: edge.toId, relationBlockId: edge.relationBlockId });
    }
    for (const row of marked.rows.slice(0, EDGE_LIMIT) as {
        target_id: string; target_box: string; erratum_id: string; erratum_box: string;
    }[]) {
        if (!scope.has(row.target_id) || !BLOCK_ID.test(row.erratum_id) || row.target_id === row.erratum_id
            || ![row.target_box, row.erratum_box].every(box => box && permMgr.canRead(box))) continue;
        const key = `${row.target_id}/${row.erratum_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push({ erratumId: row.erratum_id, targetId: row.target_id });
    }
    return {
        entries, hasMore: anchors.length > ANCHOR_LIMIT || relationships.hasMore || relationships.hasUnresolvedLegacy
            || marked.kernelTruncated || marked.rows.length > EDGE_LIMIT,
    };
}

/** 接替指针仅说明存在显式关系，不代替当前状态与原文的权威裁决。 */
export async function readKnowledgeSupersessions(client: SiYuanClient, permMgr: PermissionManager, ids: string[]) {
    const anchors = [...new Set(ids.filter(id => BLOCK_ID.test(id)))];
    const byBlockId: Record<string, Array<{ blockId: string; relationBlockId: string }>> = {};
    if (!anchors.length) return { byBlockId, hasMore: false };
    await permMgr.reload();
    const scoped = new Set(anchors.slice(0, ANCHOR_LIMIT));
    const result = await querySQLWithMeta(client, `
        SELECT DISTINCT edge.id AS relation_id,edge.box AS relation_box,
            origin.id AS from_id,origin.box AS from_box,originAtom.value AS from_type,
            destination.id AS to_id,destination.box AS to_box,destinationAtom.value AS to_type
        FROM attributes kind JOIN blocks edge ON edge.id=kind.block_id
        JOIN attributes source ON source.block_id=edge.id AND source.name=${sql(FROM)}
        JOIN attributes target ON target.block_id=edge.id AND target.name=${sql(TO)}
        JOIN blocks origin ON origin.id=source.value
        JOIN blocks destination ON destination.id=target.value
        JOIN attributes originAtom ON originAtom.block_id=origin.id AND originAtom.name='custom-atom-type'
        JOIN attributes destinationAtom ON destinationAtom.block_id=destination.id AND destinationAtom.name='custom-atom-type'
        WHERE kind.name=${sql(KIND)} AND kind.value='supersedes'
        AND target.value IN (${sqlList([...scoped])})
        AND origin.id<>destination.id AND edge.id<>origin.id AND edge.id<>destination.id
        AND NOT EXISTS (SELECT 1 FROM attributes status WHERE status.block_id=edge.id AND status.name=${sql(STATUS)} AND status.value='retired')
        AND EXISTS (SELECT 1 FROM refs WHERE block_id=edge.id AND def_block_id=origin.id)
        AND EXISTS (SELECT 1 FROM refs WHERE block_id=edge.id AND def_block_id=destination.id)
        ${readableBoxes(permMgr, ['edge.box', 'origin.box', 'destination.box'])}
        ORDER BY edge.id LIMIT ${EDGE_LIMIT + 1}
    `);
    const found = new Set<string>();
    let count = 0;
    for (const row of result.rows as RelationRow[]) {
        if (![row.relation_box, row.from_box, row.to_box].every(box => box && permMgr.canRead(box))) continue;
        if (![row.relation_id, row.from_id, row.to_id].every(id => BLOCK_ID.test(id)) || !scoped.has(row.to_id)) continue;
        if (!isKnowledgeRelationDirectionAllowed('supersedes', row.from_type, row.to_type)) continue;
        const key = `${row.from_id}/${row.to_id}`;
        if (found.has(key)) continue;
        found.add(key);
        if (count++ >= EDGE_LIMIT) continue;
        (byBlockId[row.to_id] ??= []).push({ blockId: row.from_id, relationBlockId: row.relation_id });
    }
    return { byBlockId, hasMore: anchors.length > ANCHOR_LIMIT || result.kernelTruncated || result.rows.length > EDGE_LIMIT };
}
