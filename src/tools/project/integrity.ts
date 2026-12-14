import { z } from 'zod';
import type { SiYuanClient } from '../../api/client';
import type { PermissionManager } from '../../core/permissions';
import { batchGetBlockAttrs } from '../../api/block';
import { querySQLWithMeta } from '../../api/search';
import { readProjectSourceState } from '../../core/project-sources';
import { isKnowledgeRelationDirectionAllowed } from '../../core/knowledge-write-contract';
import { ensurePermissionForAvId, extractAvRowLookup } from '../av/handlers';
import { discoverProjectKnowledgeCatalogs } from './knowledge-catalog';
import { escapeSqlString } from '../internal/context';

export const AuditIntegritySchema = z.object({
    action: z.literal('audit_integrity'),
    projectId: z.string().trim().min(1).max(256),
    sourcePaths: z.array(z.string().min(1)).max(200).optional().describe('需要归档的清单相对路径。省略时仅检查登记的核心文件。'),
});

type Issue = { code: string; id?: string };
const blockId = /^\d{14}-[a-z0-9]{7}$/;
const ids = (values: string[]) => values.filter(id => blockId.test(id)).map(id => "'" + id + "'").join(',') || 'NULL';

export async function auditIntegrity(client: SiYuanClient, perm: PermissionManager,
    args: z.infer<typeof AuditIntegritySchema>, hub: string, products: { id: string; atomType: string; sourceRole?: string }[],
    diagnostics: (Issue & { blockId?: string })[], fileEnabled: boolean, avEnabled: boolean) {
    const { projectId } = args;
    const confirmedIssues: Issue[] = [];
    const unverified: Issue[] = [];
    const report = (code: string, id?: string) => confirmedIssues.push({ code, id });
    const pending = (code: string, id?: string) => unverified.push({ code, id });
    const rows = async (stmt: string, scope: string) => {
        const found: Record<string, string>[] = [];
        for (let offset = 0; offset < 3000; offset += 60) {
            const page = await querySQLWithMeta(client, stmt + ' LIMIT 60 OFFSET ' + offset);
            found.push(...page.rows as Record<string, string>[]);
            if (page.kernelTruncated || page.rows.length < 60) {
                if (page.kernelTruncated) pending(scope + '_truncated');
                return found;
            }
        }
        pending(scope + '_limit');
        return found;
    };
    const meta = async (targets: string[]) => {
        const attrs: Record<string, Record<string, string>> = {};
        for (let i = 0; i < targets.length; i += 50) Object.assign(attrs, await batchGetBlockAttrs(client, targets.slice(i, i + 50)));
        return attrs;
    };
    const sources = products.filter(row => row.sourceRole === 'source-document').map(row => row.id);
    const atoms = new Set(products.filter(row => row.atomType && !row.sourceRole).map(row => row.id));
    const extra = await rows("SELECT DISTINCT b.id,b.box FROM blocks b JOIN attributes a ON a.block_id=b.id WHERE a.name='custom-knowledge-project-id' AND a.value='" +
        escapeSqlString(projectId) + "' AND EXISTS (SELECT 1 FROM attributes WHERE block_id=b.id AND name='custom-atom-type') ORDER BY b.id", 'atoms');
    for (const row of extra) if (perm.canRead(row.box)) atoms.add(row.id);
    const attrs = await meta([...new Set([...sources, ...atoms])]);
    let catalogRows = 0;
    try {
        const catalogs = avEnabled ? await discoverProjectKnowledgeCatalogs(client, perm, projectId) : [];
        if (catalogs.length !== 1) pending('catalog_missing_or_ambiguous');
        else {
            const catalog = catalogs[0];
            const view = await ensurePermissionForAvId(client, perm, catalog.avId, 'read', { blockID: catalog.catalogBlockId, databaseBlocksOnly: true });
            if (view.denied || !view.avData) throw Error();
            const bindings = extractAvRowLookup(view.avData).rows;
            catalogRows = bindings.length;
            const bound = bindings.map(row => row.sourceBlockID).filter((id): id is string => !!id && blockId.test(id));
            if (bound.length < bindings.length) pending('detached_rows');
            for (const id of sources) {
                const count = bound.filter(b => b === id).length;
                if (!count) report('catalog_row_missing', id);
                if (count > 1) report('catalog_duplicate', id);
            }
            const other = [...new Set(bound.filter(id => !sources.includes(id) && !atoms.has(id) && id !== hub))];
            if (other.length) {
                const visible = (await rows('SELECT id,box FROM blocks WHERE id IN (' + ids(other) + ') ORDER BY id', 'bindings')).filter(r => perm.canRead(r.box));
                if (visible.length < other.length) pending('binding_unreadable');
                const data = await meta(visible.map(r => r.id));
                for (const { id } of visible) {
                    const a = data[id] ?? {};
                    const scope = a['custom-source-project-id'] || a['custom-knowledge-project-id'] || a['custom-provenance-project-id'];
                    if (scope && scope !== projectId) report('catalog_wrong_project', id);
                    else if (!scope || !a['custom-source-role'] && !a['custom-atom-type']) report('catalog_identity_missing', id);
                }
            }
        }
    } catch { pending('catalog_unavailable'); }

    const compiled = new Set<string>();
    const paths = (id: string) => attrs[id]?.['custom-source-path'] || attrs[id]?.['custom-source-url'] || '';
    let files = 0;
    if (fileEnabled) {
        const state = await readProjectSourceState(client, projectId);
        const manifest = state.record?.manifest;
        const selected = args.sourcePaths ?? state.record?.coreFiles.map(f => f.relativePath) ?? [];
        if (!manifest || !selected.length || state.bindingStatus !== 'available') pending('local_manifest_unverified');
        else for (const path of selected) {
            const entry = manifest.entries.find(row => row.relativePath === path);
            if (!entry) { pending('outside_manifest', path); continue; }
            files++;
            const matches = sources.filter(id => paths(id) === path || paths(id).endsWith('/' + path));
            if (!matches.length) pending('archive_not_matched', path);
            for (const id of matches) {
                const digest = attrs[id]['custom-source-hash'];
                if (!digest || !entry.hash) pending('source_hash_unavailable', id);
                else if (digest.replace(/^sha256:/, '') !== entry.hash.replace(/^sha256:/, '')) report('source_hash_changed', id);
            }
        }
    } else pending('local_read_disabled');
    const refs = await rows('SELECT DISTINCT b.id,b.box,b.root_id,r.def_block_id AS target FROM refs r JOIN blocks b ON b.id=r.block_id WHERE (b.root_id=\'' +
        escapeSqlString(hub) + '\' OR b.id IN (' + ids([...atoms]) + ')) ORDER BY b.id,target', 'references');
    const entry = new Set(refs.filter(r => r.root_id === hub).map(r => r.target));
    for (const id of atoms) {
        const a = attrs[id];
        if (!a) { pending('atom_unreadable', id); continue; }
        if (a['custom-verification-stale'] === 'true') report('atom_stale', id);
        const source = a['custom-source-id'];
        const matched = sources.filter(s => s === source || refs.some(r => r.id === id && r.target === s));
        if (!matched.length && paths(id)) {
            const byPath = sources.filter(s => paths(s) === paths(id));
            if (byPath.length === 1) matched.push(byPath[0]);
            else if (byPath.length > 1) pending('ambiguous_source_path', id);
        }
        matched.forEach(s => compiled.add(s));
        if (!matched.length) pending('atom_source_unresolved', id);
        if (source && blockId.test(source) && !sources.includes(source)
            && await client.requestRead('/api/block/checkBlockExist', { id: source }) === false) report('source_missing', id);
        if (!entry.has(id)) pending('no_direct_hub_reference', id);
    }
    for (const id of sources) if (!compiled.has(id)) pending('no_compilation_link', id);
    const relations = await rows("SELECT DISTINCT b.id,b.box FROM blocks b JOIN attributes a ON b.id=a.block_id WHERE a.name IN ('custom-relation-from-id','custom-relation-to-id') AND a.value IN (" +
        ids([...atoms]) + ') ORDER BY b.id', 'relations');
    const edges = relations.filter(r => perm.canRead(r.box)).map(r => r.id);
    const edgeAttrs = await meta(edges);
    const endpoints = (id: string) => ['custom-relation-from-id', 'custom-relation-to-id'].map(k => edgeAttrs[id]?.[k]);
    const foreign = [...new Set(edges.flatMap(endpoints).filter(id => blockId.test(id) && !attrs[id]))];
    if (foreign.length) {
        const visible = await rows('SELECT id,box FROM blocks WHERE id IN (' + ids(foreign) + ') ORDER BY id', 'endpoints');
        Object.assign(attrs, await meta(visible.filter(r => perm.canRead(r.box)).map(r => r.id)));
    }
    for (const edge of edges) {
        const a = edgeAttrs[edge];
        if (a?.['custom-relation-status'] === 'retired') continue;
        const [from, to] = endpoints(edge);
        if (!from || !to || from === to) report('invalid_endpoints', edge);
        else if (!attrs[from] || !attrs[to]) {
            const missing = [from, to].find(id => !attrs[id])!;
            if (blockId.test(missing) && await client.requestRead('/api/block/checkBlockExist', { id: missing }) === false) report('orphan_relation', edge);
            else pending('endpoint_unreadable', edge);
        } else {
            const target = attrs[to];
            if (['deprecated','retired','superseded','withdrawn'].includes(target['custom-verification-status'])) report('retired_target', edge);
            if (!isKnowledgeRelationDirectionAllowed(a['custom-relation-kind'], attrs[from]['custom-atom-type'], target['custom-atom-type'],
                target['custom-reuse-scope'], target['custom-verification-status'])) report('invalid_relation_type', edge);
        }
    }
    for (const d of diagnostics) if (/lagging|source_project_conflict|knowledge_event_invalid/.test(d.code)) report(d.code, d.blockId ?? d.id);
    else pending(d.code, d.blockId ?? d.id);
    return { action: args.action, projectId, confirmedIssues, unverified,
        coverage: { files, fileBasis: 'registered_manifest', sources: sources.length, catalogRows, atoms: atoms.size, compiledSources: compiled.size,
            relations: edges.length, hubDirectReferences: entry.size, projectionDiagnostics: diagnostics.length, scope: 'readable_project_blocks' },
        repairPlan: [...new Set(confirmedIssues.map(i => i.code))].map(code => ({ code, ids: confirmedIssues.filter(i => i.code === code).map(i => i.id),
            next: code.includes('lagging') ? 'project.advance_projection' : code.startsWith('catalog_') ? 'av.get' : 'block.get_attrs' })) };
}
