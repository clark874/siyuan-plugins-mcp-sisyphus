import type { SiYuanClient } from '../../api/client';
import { querySQLWithMeta } from '../../api/search';
import { readKnowledgeErrata } from '../../core/knowledge-relations';
import { readErratumAcknowledgments } from '../../core/knowledge-prior-art';
import type { PermissionManager } from '../../core/permissions';
import { escapeSqlString } from '../internal/context';
import { excludedNotebookCondition } from './atom-metadata';

type Downstream = { id: string; type: string; sourcePath?: string; erratumAcked?: string };
type Reference = { sourceId: string; targetId: string; targetBox?: string };
const quoteList = (values: string[]) => values.map(value => `'${escapeSqlString(value)}'`).join(',');

export async function inspectErratumPropagation(client: SiYuanClient, permissions: PermissionManager,
    blocks: Downstream[], refs: Reference[]) {
    const downstream = new Map(blocks.filter(block => !['l', 'i', 's', 'query_embed', 'av'].includes(block.type)).map(block => [block.id, block]));
    const byPath = new Map<string, Set<string>>();
    for (const { id, sourcePath } of downstream.values()) {
        if (sourcePath && sourcePath.length <= 2048) {
            const ids = byPath.get(sourcePath) ?? new Set<string>();
            ids.add(id);
            byPath.set(sourcePath, ids);
        }
    }
    const byReference = new Map<string, Set<string>>();
    for (const { sourceId, targetId, targetBox } of refs) {
        if (!downstream.has(sourceId) || !targetBox || !permissions.canRead(targetBox)) continue;
        const ids = byReference.get(targetId) ?? new Set<string>();
        ids.add(sourceId);
        byReference.set(targetId, ids);
    }
    const refIds = [...byReference.keys()];
    const paths = [...byPath.keys()];
    const targets = new Map<string, Set<string>>();
    const limit = 400;
    const windows = Math.max(Math.ceil(refIds.length / limit), Math.ceil(paths.length / limit));
    let complete = windows <= 5;
    for (let window = 0; window < Math.min(windows, 5); window++) {
        const ids = refIds.slice(window * limit, (window + 1) * limit);
        const sharedPaths = paths.slice(window * limit, (window + 1) * limit);
        const selected = [
            ...(ids.length ? [`SELECT id FROM blocks WHERE id IN (${quoteList(ids)})`] : []),
            ...(sharedPaths.length ? [`SELECT block_id AS id FROM attributes
                WHERE name='custom-source-path' AND value IN (${quoteList(sharedPaths)})`] : []),
        ].join(' UNION ');
        const candidates = await querySQLWithMeta(client, `
            /* lint_erratum_targets */ SELECT DISTINCT b.id,b.box,path.value AS sourcePath
            FROM (${selected}) candidates JOIN blocks b ON b.id=candidates.id
            LEFT JOIN attributes path ON path.block_id=b.id AND path.name='custom-source-path'
            WHERE (
                EXISTS (SELECT 1 FROM attributes marker WHERE marker.block_id=b.id AND marker.name='custom-erratum-id' AND marker.value<>'')
                OR EXISTS (SELECT 1 FROM attributes target JOIN attributes kind ON kind.block_id=target.block_id
                    AND kind.name='custom-relation-kind' AND kind.value='erratum-for'
                    WHERE target.name='custom-relation-to-id' AND target.value=b.id)
            ) ${excludedNotebookCondition(permissions, 'b.box')}
            ORDER BY b.id LIMIT 101
        `);
        complete &&= !candidates.kernelTruncated && candidates.rows.length <= 100;
        for (const { id, box, sourcePath } of candidates.rows.slice(0, 100) as { id: string; box: string; sourcePath?: string }[]) {
            if (!box || !permissions.canRead(box)) continue;
            let group = targets.get(id);
            if (!group) { group = new Set<string>(); targets.set(id, group); }
            for (const source of byReference.get(id) ?? []) if (source !== id) group.add(source);
            for (const source of byPath.get(sourcePath ?? '') ?? []) if (source !== id) group.add(source);
        }
    }
    const matched = [...targets].filter(([, references]) => references.size).map(([id]) => id);
    complete &&= matched.length <= 100;
    const errata = await readKnowledgeErrata(client, permissions, matched.slice(0, 100));
    complete &&= !errata.hasMore;
    const findings = new Map<string, { rule: 'erratum_propagation_pending'; ids: string[]; targetId: string; erratumId: string }>();
    const acknowledgments = new Map<string, string[]>();
    for (const { erratumId, targetId } of errata.entries) {
        for (const id of targets.get(targetId) ?? []) {
            if (id === erratumId) continue;
            if (!acknowledgments.has(id)) acknowledgments.set(id, readErratumAcknowledgments(downstream.get(id)?.erratumAcked) ?? []);
            if (acknowledgments.get(id)?.includes(erratumId)) continue;
            findings.set(`${id}/${targetId}/${erratumId}`, { rule: 'erratum_propagation_pending', ids: [id], targetId, erratumId });
        }
    }
    return { complete, findings: [...findings.values()] };
}
