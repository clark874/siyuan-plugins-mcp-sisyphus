import { z } from 'zod';
import type { SiYuanClient } from '../../api/client';
import { escapeSqlString } from '../internal/context';
import { querySQLWithMeta } from '../../api/search';
import type { PermissionManager } from '../../core/permissions';
import { PAPER_KEY, PAPER_BOUNDARIES } from '../../core/knowledge-prior-art';
import { readKnowledgeRelations } from '../../core/knowledge-relations';
import { knowledgeDependencyDirection } from '../../core/knowledge-write-contract';
import { readKnowledgeSymbolDefinitions } from '../../core/knowledge-verification';
import { atomProjectCondition, excludedNotebookCondition } from '../search/atom-metadata';

export const PaperManifestSchema = z.object({
    action: z.literal('paper_manifest'),
    projectId: z.string().trim().min(1).max(256),
    paperKey: z.string().trim().regex(PAPER_KEY).describe('项目内部论文键，精确匹配，区分大小写。'),
});

type Claim = { id: string; box: string; atomType?: string; theoremKey?: string; primaryPaper?: string; reusingPapers?: string;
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
        ${field('verification-stale')} AS stale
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
        if (!byId.has(child) || !byId.has(parent)) { partial = true; return; }
        if (!parents.has(child)) parents.set(child, new Set());
        parents.get(child)!.add(parent);
    };
    // 共用正式关系的读取、方向和两端权限检查。按读取器支持的锚点上限分批。
    const ids = rows.some(row => row.primaryPaper || row.reusingPapers) ? [...byId.keys()] : [];
    for (let i = 0; i < ids.length; i += pageSize) {
        const graph = await readKnowledgeRelations(client, permissions, ids.slice(i, i + pageSize), undefined, 500);
        partial ||= graph.hasMore || graph.hasUnresolvedLegacy;
        for (const { kind, fromId, toId } of graph.edges) {
            if (kind === 'constrained-by') continue;
            const direction = knowledgeDependencyDirection(kind);
            if (direction === 'forward' || direction === 'both') add(toId, fromId);
            if (direction === 'reverse' || direction === 'both') add(fromId, toId);
        }
    }
    return { rows, byId, parents, partial };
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

export async function paperManifest(client: SiYuanClient, permissions: PermissionManager, args: z.infer<typeof PaperManifestSchema>) {
    const data = await readClaims(client, permissions, args.projectId);
    const { roots, seen, reused, warnings } = inspectClaims(data, args.paperKey);
    const describe = (row: Claim) => ({ id: row.id, theoremKey: row.theoremKey, primaryPaper: row.primaryPaper,
        reusingPapers: papers(row), boundary: row.boundary, verificationStatus: row.verificationStatus });
    const symbols = new Map<string, { id: string; definition: string }>();
    for (const id of seen.keys()) {
        const row = data.byId.get(id)!;
        if (row.atomType === 'theorem' && !row.theoremKey) warnings.push({ rule: 'theorem_key_missing', ids: [id] });
        if (!row.primaryPaper) warnings.push({ rule: 'paper_assignment_missing', ids: [id] });
        if (row.stale || row.verificationStatus !== 'evidence-verified') warnings.push({ rule: 'paper_evidence_review', ids: [id] });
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
    return { ...args, scope: 'readable_project_atoms', partial: data.partial || !roots.length || warnings.some(w => w.rule === 'paper_assignment_missing' || w.rule === 'theorem_key_missing'),
        primaryClaims,
        reusedClaims: reused.filter(row => papers(row).includes(args.paperKey)).map(describe),
        disclosures: [
            ...primaryClaims.filter(row => row.reusingPapers.length).map(row => ({ ...row, registered: true, via: row.id })),
            ...reused.map(row => ({ ...describe(row), registered: papers(row).includes(args.paperKey), via: seen.get(row.id) })),
        ],
        warnings };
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
