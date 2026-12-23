import { z } from 'zod';
import type { SiYuanClient } from '../../api/client';
import type { PermissionManager } from '../../core/permissions';
import { batchGetBlockAttrs } from '../../api/block';
import { querySQLWithMeta } from '../../api/search';
import { readProjectSourceDelta, readProjectSourceState } from '../../core/project-sources';
import { isKnowledgeRelationDirectionAllowed } from '../../core/knowledge-write-contract';
import { ensurePermissionForAvId, extractAvRowLookup } from '../av/handlers';
import { discoverProjectKnowledgeCatalogs } from './knowledge-catalog';
import { requireProjectSourceAnchorAccess } from '../file/handlers';
import { escapeSqlString } from '../internal/context';

export const AuditIntegritySchema = z.object({
    action: z.literal('audit_integrity'),
    projectId: z.string().trim().min(1).max(256),
    includeLocalDelta: z.boolean().optional().describe('按已登记范围只读核对本机文件差量。仅对清单内有指纹的核心文件比较哈希，不修改清单。'),
    sourcePaths: z.array(z.string().min(1)).max(200).optional().describe('需要归档的清单相对路径。省略时仅检查登记的核心文件。'),
});

const sourceReview = {
    invalidId: '核对旧来源键与正式块号，不按同名路径替换。',
    outsideArchive: '核对来源块所属项目及归档角色，不覆盖现有编号。',
    ambiguousPath: '同路径有多个版本，核对原件指纹和适用范围。',
    mentionOnly: '回读引用及原文范围，区分普通提及与证据。',
    manifest: '按来源清单核对文件、版本和原文范围。',
    pathOnly: '将文件路径和指纹与登记的原文逐项比对。',
    absent: '追查编译事件和原始材料，未找到前保留待核。',
};
type Issue = { code: string; id?: string; reason?: keyof typeof sourceReview };
const blockId = /^\d{14}-[a-z0-9]{7}$/;
const ids = (values: string[]) => values.filter(id => blockId.test(id)).map(id => "'" + id + "'").join(',') || 'NULL';

const proofOrScript = /(?:\.(?:py|r|do|jl|m|sh|js|ts|ipynb|sql|sas|sps|lean|v|thy)|(?:proof|证明)[^/]*\.(?:md|tex|txt))$/iu;
function evidencePaths(attrs: Record<string, string>) {
    const paths: string[] = [];
    for (const key of ['custom-verification-artifact-digests', 'custom-verification-external-artifact-digests']) {
        if (!attrs[key]) continue;
        try {
            const files = JSON.parse(attrs[key]);
            if (!Array.isArray(files)) continue;
            for (const file of files) {
                const path = file?.relativePath ?? file?.absolutePath;
                if (typeof path === 'string' && path.trim() && /^(?:sha256:)?[a-f0-9]{64}$/i.test(file?.sha256)) paths.push(path);
            }
        } catch { /* 格式无效的历史登记不计入。 */ }
    }
    return paths;
}

export async function auditIntegrity(client: SiYuanClient, perm: PermissionManager,
    args: z.infer<typeof AuditIntegritySchema>, hub: string, products: { id: string; atomType: string; sourceRole?: string }[],
    diagnostics: (Issue & { blockId?: string })[], fileEnabled: boolean, avEnabled: boolean, scanEnabled = false) {
    const { projectId } = args;
    const confirmedIssues: Issue[] = [];
    const unverified: Issue[] = [];
    const report = (code: string, id?: string) => confirmedIssues.push({ code, id });
    const pending = (code: string, id?: string) => unverified.push({ code, id });
    const rows = async (stmt: string, scope: string) => {
        const found: Record<string, string>[] = [];
        for (let offset = 0; offset < 3000 || scope === 'references'; offset += 60) {
            const page = await querySQLWithMeta(client, stmt + ' LIMIT 60 OFFSET ' + offset);
            if (offset && page.rows.length && scope === 'references') {
                const row = page.rows[0] as Record<string, string>;
                const previous = found[found.length - 1];
                if (row.id < previous.id || (row.id === previous.id && row.target <= previous.target)) {
                    pending('references_window_changed');
                    return found;
                }
            }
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
    const sourceEntries = products.filter(row => row.sourceRole === 'source-entry').map(row => row.id);
    const archives = new Set([...sourceEntries, ...sources]);
    const atoms = new Set(products.filter(row => row.atomType && !row.sourceRole).map(row => row.id));
    const extra = await rows("SELECT DISTINCT b.id,b.box FROM blocks b JOIN attributes a ON a.block_id=b.id WHERE a.name='custom-knowledge-project-id' AND a.value='" +
        escapeSqlString(projectId) + "' AND EXISTS (SELECT 1 FROM attributes WHERE block_id=b.id AND name='custom-atom-type') ORDER BY b.id", 'atoms');
    for (const row of extra) if (perm.canRead(row.box) && !archives.has(row.id)) atoms.add(row.id);
    const attrs = await meta([...archives, ...atoms]);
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
            const other = [...new Set(bound.filter(id => !archives.has(id) && !atoms.has(id) && id !== hub))];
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
    let localDelta: Awaited<ReturnType<typeof readProjectSourceDelta>> | undefined;
    if (fileEnabled) {
        const state = await readProjectSourceState(client, projectId);
        const record = state.record;
        const manifest = record?.manifest;
        const selected = args.sourcePaths ?? record?.coreFiles.map(f => f.relativePath) ?? [];
        const authorized = record?.hubBlockId === hub && (!record.manifestBlockId || record.manifestBlockId === hub
            || await requireProjectSourceAnchorAccess(client, perm, 'read')([record.manifestBlockId]).then(() => true, () => false));
        if (!authorized || !manifest || state.bindingStatus !== 'available') pending('local_manifest_unverified');
        else {
            if (args.includeLocalDelta) {
                if (!scanEnabled) pending('local_scan_disabled');
                else {
                    localDelta = await readProjectSourceDelta(client, record).catch(() => undefined);
                    if (!localDelta || localDelta.partial) pending('local_delta_unverified');
                }
            }
            if (!selected.length && !args.includeLocalDelta) pending('local_manifest_unverified');
            for (const path of selected) {
                const entry = manifest.entries.find(row => row.relativePath === path);
                if (!entry) { pending('outside_manifest', path); continue; }
                files++;
                // 入口参与文件核对，但不要求它绑定资料目录或被原子编译。
                const matches = [...archives].filter(id => paths(id) === path || paths(id).endsWith('/' + path));
                if (!matches.length) { pending('archive_not_matched', path); continue; }
                const digest = (id: string) => attrs[id]?.['custom-source-hash']?.replace(/^sha256:/, '');
                const expected = entry.hash?.replace(/^sha256:/, '');
                if (expected && matches.some(id => digest(id) === expected)) continue;
                if (matches.length > 1) pending('ambiguous_archive_path', path);
                else if (!digest(matches[0]) || !expected) pending('source_hash_unavailable', matches[0]);
                else report('source_hash_changed', matches[0]);
            }
        }
    } else pending('local_read_disabled');
    const refs = await rows('SELECT DISTINCT b.id,b.box,b.root_id,r.def_block_id AS target FROM refs r JOIN blocks b ON b.id=r.block_id WHERE (b.root_id=\'' +
        escapeSqlString(hub) + '\' OR b.id IN (' + ids([...atoms]) + ')) ORDER BY b.id,target', 'references');
    const entry = new Set(refs.filter(r => r.root_id === hub).map(r => r.target));
    // 中枢可经事件中的真实引用或知识页包含的原子到达成果，仅检查一层中转。
    const indirect = new Set<string>();
    const remaining = ids([...atoms].filter(id => !entry.has(id)));
    if (entry.size && remaining !== 'NULL') {
        const via = ids([...entry]);
        const reachable = await rows(
            'SELECT b.id,b.box FROM blocks b WHERE b.id IN (' + remaining + ') AND b.root_id IN (' + via + ') ' +
            'UNION SELECT r.def_block_id AS id,b.box FROM refs r JOIN blocks b ON b.id=r.block_id WHERE r.def_block_id IN (' +
            remaining + ') AND (b.id IN (' + via + ') OR b.root_id IN (' + via + ')) ORDER BY 1,2', 'hub_indirect');
        for (const row of reachable) if (perm.canRead(row.box)) indirect.add(row.id);
    }
    const reuseReadiness = { atoms: atoms.size, withProjectId: 0, withOriginalSource: 0, withConditions: 0, withReusablePart: 0,
        withNonInheritable: 0, withProofOrScript: 0, unreadable: 0, basis: '按可读属性及来源关联统计。证明或脚本定位按登记路径文件名或证明原子的来源范围识别，未验证内容。' };
    const sourceBasis = { explicit: 0, byPath: 0, scopedReference: 0, mentionOnly: 0, invalidId: 0, outsideArchive: 0, absent: 0 };
    const unresolved = new Map<keyof typeof sourceReview, number>();
    let compiledAtoms = 0;
    for (const id of atoms) {
        const a = attrs[id];
        if (!a) { pending('atom_unreadable', id); reuseReadiness.unreadable++; continue; }
        if (a['custom-verification-stale'] === 'true') report('atom_stale', id);
        // 显式来源优先，禁止同路径旧资料或正文中的普通提及替代失效的来源编号。
        const source = a['custom-source-id']?.trim();
        const matched: string[] = [];
        let reason: keyof typeof sourceReview = 'absent';
        if (source) {
            if (archives.has(source)) { matched.push(source); sourceBasis.explicit++; }
            else {
                reason = blockId.test(source) ? 'outsideArchive' : 'invalidId';
                sourceBasis[reason]++;
            }
        } else {
            const links = sources.filter(s => refs.some(r => r.id === id && r.target === s));
            const byPath = paths(id) ? sources.filter(s => paths(s) === paths(id)) : [];
            if (byPath.length === 1) { matched.push(byPath[0]); sourceBasis.byPath++; }
            else if (links.length === 1 && a['custom-source-range']?.trim() && !paths(id)) {
                matched.push(links[0]); sourceBasis.scopedReference++;
            } else {
                if (byPath.length > 1) pending('ambiguous_source_path', id);
                // 线索仅供人工复核，不改变归档关联、编译计数或证据等级。
                reason = byPath.length > 1 ? 'ambiguousPath' : links.length ? 'mentionOnly'
                    : a['custom-source-manifest']?.trim() ? 'manifest' : paths(id) ? 'pathOnly' : 'absent';
                if (links.length) sourceBasis.mentionOnly++;
                else sourceBasis.absent++;
            }
        }
        matched.forEach(s => { if (sources.includes(s)) compiled.add(s); });
        if (matched.length) compiledAtoms++;
        else {
            unverified.push({ code: 'atom_source_unresolved', id, reason });
            unresolved.set(reason, (unresolved.get(reason) ?? 0) + 1);
        }
        if (source && blockId.test(source) && !archives.has(source)
            && await client.requestRead('/api/block/checkBlockExist', { id: source }) === false) report('source_missing', id);
        if (!entry.has(id) && !indirect.has(id)) pending('hub_reachability_unverified', id);

        const owners = [a['custom-knowledge-project-id'], a['custom-source-project-id'], a['custom-provenance-project-id']].filter(Boolean);
        if (owners.length && owners.every(owner => owner === projectId)) reuseReadiness.withProjectId++;
        if (a['custom-reuse-conditions']?.trim()) reuseReadiness.withConditions++;
        if (a['custom-reusable-part']?.trim()) reuseReadiness.withReusablePart++;
        if (a['custom-non-inheritable']?.trim()) reuseReadiness.withNonInheritable++;
        const originals = evidencePaths(a);
        if (!source || matched.length) originals.push(...[paths(id), ...matched.map(paths)].filter(path => path.trim()));
        if (matched.length || originals.length) {
            reuseReadiness.withOriginalSource++;
            if (originals.some(path => proofOrScript.test(path)) || a['custom-atom-type'] === 'proof' && a['custom-source-range']?.trim()) {
                reuseReadiness.withProofOrScript++;
            }
        }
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
    // 清单可能包含数千个输出。保留完整计数和点名路径，其他路径仅列样例。
    const counts: Record<string, number> = {};
    let truncated = false;
    if (localDelta) {
        const requested = new Set(args.sourcePaths ?? []);
        for (const key of ['added','modified','missing','unregistered','metadataOnly','unverified'] as const) {
            const paths = localDelta[key];
            counts[key] = paths.length;
            localDelta[key] = paths.filter((p, i) => i < 30 || requested.has(p));
            truncated ||= paths.length !== localDelta[key].length;
        }
    }
    return { action: args.action, projectId, confirmedIssues, unverified, reuseReadiness,
        ...(args.includeLocalDelta && { localDelta: localDelta ? { ...localDelta, counts, truncated } : { partial: true, unavailable: true } }),
        sourceReview: [...unresolved].map(([reason, count]) => ({ reason, count, next: sourceReview[reason] })),
        coverage: { files, sourceBasis, referenceRows: refs.length, referencesComplete: !unverified.some(i => i.code.startsWith('references_')), fileBasis: 'registered_manifest', sources: sources.length, sourceEntries: sourceEntries.length,
            catalogRows, atoms: atoms.size, compiledSources: compiled.size, compiledAtoms, hubIndirectReferences: indirect.size,
            relations: edges.length, hubDirectReferences: entry.size, projectionDiagnostics: diagnostics.length, scope: 'readable_project_blocks' },
        repairPlan: [...new Set(confirmedIssues.map(i => i.code))].map(code => ({ code, ids: confirmedIssues.filter(i => i.code === code).map(i => i.id),
            next: code.includes('lagging') ? 'project.advance_projection' : code.startsWith('catalog_') ? 'av.get' : 'block.get_attrs' })) };
}
