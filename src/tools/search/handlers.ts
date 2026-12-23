import { createHash } from 'node:crypto';
import * as searchApi from '../../api/search';
import { PROJECT_PATH_WINDOW, retrieveKnowledgeCandidates, attachKnowledgeContext, rerankKnowledgeCandidates } from './retrieval';
import { keywordSearchWithFallback, possibleDuplicateIds, searchCoverage, textDuplicates } from './result-quality';
import { redactText } from '../../shared/text-security';
import { normalizeAnchorToken } from '../../core/attribute-governance';
import { readKnowledgeErrata, readKnowledgeRelations, readKnowledgeSupersessions } from '../../core/knowledge-relations';
import { findPriorArtAnchorVariants, findPriorArtDuplicateClaims, isPriorArtArchivePending, readPriorArtAnchors, validatePriorArtDescriptor } from '../../core/knowledge-prior-art';
import { workflowRecommendation } from '../../core/playbooks';
import { loadToolConfigFromApiFileWithStatus } from '../../core/config';
import { callOfficialMcpTool } from '../../core/official-mcp-bridge';
import { readProjectKnowledgeCatalog } from '../project/knowledge-catalog';
import type { SearchAction } from '../../core/config';
import {
    expandTypeShortcodes,
    getFulltextSortName,
    getSearchMethodName,
    normalizeSearchBlocksForAi,
    resolveSearchMethod,
    resolveSortAlias,
    resolveTypeRecord,
} from '../../core/normalize';
import {
    SearchCheckAnchorSchema,
    SearchCriteriaListSchema,
    SearchCriteriaRemoveSchema,
    SearchCriteriaSaveSchema,
    SearchFindReplaceSchema,
    SearchFulltextSchema,
    SearchGetBacklinksSchema,
    SearchListInvalidRefsSchema,
    SearchListAtomsSchema,
    SearchLintSchema,
    SearchKnowledgeSchema,
    SearchImpactSchema,
    SearchSemanticSchema,
    SearchQuerySqlSchema,
    SearchSqlSchemaSchema,
    SearchRefsSchema,
} from '../../core/types';
import { ensurePermissionForDocumentId, ensurePermissionForNotebook, escapeSqlString, resolveNotebookForPath } from '../internal/context';
import type { ToolActionHandler } from '../internal/define-tool';
import { enrichItemsWithNotebookNames } from '../internal/helpers/notebook-names';
import { applyTruncation, createErrorResult, createJsonResult, createPaginatedResult, type ToolResult, type TruncationMeta } from '../internal/shared';
import {
    createPartialMetadata,
    filterBacklinkResultByPermission,
    filterFullTextSearchResultByPermission,
    filterItemsByPermission,
    hasRestrictedNotebookPermissions,
    isPermissionRelatedApiError,
} from './permission-filter';
import { assertReadOnlySql, getBacklinksWithDiagnostics, sqlSearchHint } from './sql-builder';
import { researchImpact, researchKnowledge } from './research';
import { lintKnowledgeScope } from './lint';
import { atomProjectCondition, excludedNotebookCondition, listAtoms } from './atom-metadata';

const SEARCH_TOOL_NAME = 'search';

type SearchFulltextArgs = ReturnType<(typeof SearchFulltextSchema)['parse']>;
type SearchFindReplaceArgs = ReturnType<(typeof SearchFindReplaceSchema)['parse']>;
type SearchKnowledgeArgs = ReturnType<(typeof SearchKnowledgeSchema)['parse']> & { query: string };
type SearchSemanticArgs = ReturnType<(typeof SearchSemanticSchema)['parse']>;
type SearchCheckAnchorArgs = ReturnType<(typeof SearchCheckAnchorSchema)['parse']>;
type SearchMethodArgs = {
    method?: number;
    methodName?: string;
};

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function resolveAliasString(primary: string | undefined, alias: string | undefined): string | undefined {
    return isNonEmptyString(alias) ? alias : primary;
}

function buildResolvedArgs(values: Record<string, unknown>): { resolvedArgs?: Record<string, unknown> } {
    const filteredEntries = Object.entries(values).filter(([, value]) => value !== undefined);
    if (filteredEntries.length === 0) return {};
    return { resolvedArgs: Object.fromEntries(filteredEntries) };
}

function buildTruncationSummary(itemCount: number, meta?: TruncationMeta): { showing: number; truncated: boolean; hint?: string } {
    return meta
        ? {
            showing: meta.showing,
            truncated: meta.truncated,
            hint: meta.hint,
        }
        : {
            showing: itemCount,
            truncated: false,
        };
}

function normalizeReferencedBlocks(items: unknown[] | undefined): unknown[] {
    if (!Array.isArray(items)) return [];
    return normalizeSearchBlocksForAi(items);
}

function resolveFulltextTypes(parsed: SearchFulltextArgs): Record<string, boolean> | undefined {
    let resolvedTypes = parsed.types ? resolveTypeRecord(parsed.types) : parsed.types;
    if (parsed.typeShortcodes && parsed.typeShortcodes.length > 0) {
        const expanded = expandTypeShortcodes(parsed.typeShortcodes);
        resolvedTypes = { ...expanded, ...resolvedTypes };
    }
    return resolvedTypes as Record<string, boolean> | undefined;
}

function resolveFulltextRequestPageSize(parsed: SearchFulltextArgs): number | undefined {
    return parsed.parentId
        ? Math.min((parsed.pageSize ?? 32) * 3, 128)
        : parsed.pageSize;
}

function readStringField(row: Record<string, unknown>, ...keys: string[]): string {
    for (const key of keys) {
        const value = row[key];
        if (typeof value === 'string') return value;
    }
    return '';
}

function sqlStringList(values: string[]): string {
    return values.map((value) => `'${escapeSqlString(value)}'`).join(', ');
}

function splitAnchorTokens(value: string): string[] {
    return value
        .replace(/，/g, ',')
        .split(',')
        .map(normalizeAnchorToken)
        .filter((token) => token.length > 0);
}

function splitAnchorScopes(value: unknown): string[] {
    return typeof value === 'string' ? splitAnchorTokens(value) : [];
}

type AnchorNamespaceRow = Record<string, unknown>;

type AnchorMatch = {
    id: string;
    rootId: string;
    box: string;
    path: string;
    hpath: string;
    type: string;
    name: string;
    alias: string;
    content: string;
    updated: string;
    token: string;
    kind: 'name' | 'alias';
    scopes: string[];
};

type AnchorTrustMetadata = {
    atomType?: string;
    verificationStatus?: string;
    verificationEvidence?: string;
    verificationStale?: boolean;
    priorArtAnchors?: string[];
    projectId?: string;
    sourceProjectId?: string;
    sourceArchiveState?: string;
    sourceMetadata?: Record<string, string>;
};

const PRIOR_ART_TRUST_ATTRIBUTES = ['custom-verification-evidence', 'custom-atom-type',
    'custom-prior-art-anchors', 'custom-knowledge-project-id', 'custom-source-project-id', 'custom-source-archive-state'];

const TRUST_ATTRIBUTE_NAMES = new Set([
    'custom-verification-status',
    'custom-verification-stale',
    'custom-source-url',
    'custom-source-hash',
    'custom-source-checked',
]);

function knowledgePathInRequestedScope(row: AnchorNamespaceRow, parsed: SearchKnowledgeArgs): boolean {
    const box = readStringField(row, 'box');
    if (parsed.notebooks?.length && !parsed.notebooks.includes(box)) return false;
    const path = readStringField(row, 'path');
    if (parsed.paths?.length && !parsed.paths.some((prefix) => {
        const value = prefix.startsWith('/') ? path : `${box}${path}`;
        const parent = prefix.replace(/\/$/, '');
        return value === prefix || value === `${parent}.sy` || value.startsWith(`${parent}/`);
    })) return false;
    return true;
}

function namespaceRowInRequestedScope(row: AnchorNamespaceRow, parsed: SearchKnowledgeArgs): boolean {
    if (!knowledgePathInRequestedScope(row, parsed)) return false;
    if (parsed.types && Object.keys(parsed.types).length > 0) {
        const type = readStringField(row, 'type');
        const normalizedType = Object.keys(resolveTypeRecord({ [type]: true }))[0] ?? type;
        if (parsed.types[type] !== true && parsed.types[normalizedType] !== true) return false;
    }
    if (parsed.subTypes && Object.keys(parsed.subTypes).length > 0) {
        const subtype = readStringField(row, 'subtype');
        if (parsed.subTypes[subtype] !== true) return false;
    }
    return true;
}

async function loadReadableAnchorNamespace(
    client: Parameters<ToolActionHandler>[0]['client'],
    permMgr: Parameters<ToolActionHandler>[0]['permMgr'],
    parsed: SearchKnowledgeArgs,
): Promise<{ rows: AnchorNamespaceRow[]; permissionFilteredCount: number; complete: boolean }> {
    await permMgr.reload();
    const { rows: rawRows, kernelTruncated } = await searchApi.querySQLWithMeta(client, [
        '/* namespace_probe */ SELECT id, root_id, box, path, hpath, type, subtype, name, alias, updated',
        'FROM blocks',
        "WHERE (COALESCE(name, '') != '' OR COALESCE(alias, '') != '')",
        ...(parsed.projectId ? [`AND ${atomProjectCondition(parsed.projectId, 'blocks.id')}`, excludedNotebookCondition(permMgr, 'box')] : []),
        'LIMIT 10000',
    ].join(' '));
    const filtered = await filterItemsByPermission(client, rawRows, permMgr);
    return {
        rows: filtered.items
            .filter((row): row is AnchorNamespaceRow => !!row && typeof row === 'object' && !Array.isArray(row))
            .filter((row) => namespaceRowInRequestedScope(row, parsed)),
        permissionFilteredCount: filtered.removedCount,
        complete: !kernelTruncated && rawRows.length < 10000,
    };
}

async function hydrateAnchorContents(
    client: Parameters<ToolActionHandler>[0]['client'],
    matches: AnchorMatch[],
): Promise<AnchorMatch[]> {
    const missingIds = matches.filter((item) => !item.content).map((item) => item.id);
    if (missingIds.length === 0) return matches;
    const rows = await searchApi.querySQL(client, [
        '/* namespace_anchor_content */ SELECT id, content FROM blocks',
        `WHERE id IN (${sqlStringList(missingIds)}) LIMIT ${missingIds.length}`,
    ].join(' '));
    const contentById = new Map<string, string>();
    for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        const typed = row as Record<string, unknown>;
        const id = readStringField(typed, 'id');
        if (id) contentById.set(id, readStringField(typed, 'content'));
    }
    return matches.map((item) => ({ ...item, content: contentById.get(item.id) ?? item.content }));
}

async function loadAnchorScopes(
    client: Parameters<ToolActionHandler>[0]['client'],
    ids: string[],
): Promise<Map<string, string[]>> {
    if (ids.length === 0) return new Map();
    const rows = await searchApi.querySQL(client, [
        '/* namespace_scope_metadata */ SELECT block_id, value FROM attributes',
        "WHERE name = 'custom-anchor-scope'",
        `AND block_id IN (${sqlStringList(ids)}) LIMIT 10000`,
    ].join(' '));
    const result = new Map<string, string[]>();
    for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        const typed = row as Record<string, unknown>;
        const id = readStringField(typed, 'block_id');
        if (id) result.set(id, splitAnchorScopes(typed.value));
    }
    return result;
}

async function loadAnchorTrustMetadata(
    client: Parameters<ToolActionHandler>[0]['client'],
    ids: string[],
    includeEvidence = false,
): Promise<Map<string, AnchorTrustMetadata>> {
    if (ids.length === 0) return new Map();
    const rows = await searchApi.querySQL(client, [
        '/* namespace_trust_metadata */ SELECT block_id, name, value FROM attributes',
        `WHERE block_id IN (${sqlStringList(ids)})`,
        `AND (name IN (${sqlStringList([...TRUST_ATTRIBUTE_NAMES])})${includeEvidence ? ` OR name IN (${sqlStringList(PRIOR_ART_TRUST_ATTRIBUTES)})` : ''}) LIMIT 10000`,
    ].join(' '));
    const result = new Map<string, AnchorTrustMetadata>();
    for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        const typed = row as Record<string, unknown>;
        const id = readStringField(typed, 'block_id');
        const name = readStringField(typed, 'name');
        const rawValue = readStringField(typed, 'value');
        if (!id || (!TRUST_ATTRIBUTE_NAMES.has(name) && !(includeEvidence && PRIOR_ART_TRUST_ATTRIBUTES.includes(name)))) continue;
        const current = result.get(id) ?? {};
        if (name === 'custom-verification-status') {
            current.verificationStatus = rawValue;
        } else if (name === 'custom-verification-evidence') {
            current.verificationEvidence = redactText(rawValue).content;
        } else if (name === 'custom-atom-type') {
            current.atomType = rawValue;
        } else if (name === 'custom-verification-stale') {
            current.verificationStale = rawValue === 'true';
        } else if (name === 'custom-prior-art-anchors') {
            current.priorArtAnchors = readPriorArtAnchors(rawValue);
        } else if (name === 'custom-knowledge-project-id') {
            current.projectId = rawValue;
        } else if (name === 'custom-source-project-id') {
            current.sourceProjectId = rawValue;
        } else if (name === 'custom-source-archive-state') {
            current.sourceArchiveState = rawValue;
        } else {
            current.sourceMetadata = { ...current.sourceMetadata, [name]: redactText(rawValue).content };
        }
        result.set(id, current);
    }
    return result;
}

function anchorMatchesForToken(rows: AnchorNamespaceRow[], token: string): AnchorMatch[] {
    const matches = new Map<string, AnchorMatch>();
    for (const row of rows) {
        const id = readStringField(row, 'id');
        if (!id) continue;
        const name = readStringField(row, 'name');
        const aliases = splitAnchorTokens(readStringField(row, 'alias'));
        const normalizedName = normalizeAnchorToken(name);
        const kind = normalizedName === token ? 'name' : aliases.includes(token) ? 'alias' : undefined;
        if (!kind) continue;
        matches.set(id, {
            id,
            rootId: readStringField(row, 'root_id'),
            box: readStringField(row, 'box'),
            path: readStringField(row, 'path'),
            hpath: readStringField(row, 'hpath'),
            type: readStringField(row, 'type'),
            name,
            alias: readStringField(row, 'alias'),
            content: readStringField(row, 'content'),
            updated: readStringField(row, 'updated'),
            token,
            kind,
            scopes: [],
        });
    }
    return [...matches.values()];
}

function safeContainedAnchorToken(token: string): boolean {
    const compact = token.replace(/\s+/g, '');
    if (/\p{Script=Han}/u.test(compact)) return [...compact].length >= 2;
    return compact.length >= 4;
}

function namespaceResultItem(match: AnchorMatch, trust?: AnchorTrustMetadata): Record<string, unknown> {
    return {
        id: match.id,
        rootId: match.rootId,
        box: match.box,
        hpath: match.hpath,
        type: match.type,
        name: match.name,
        alias: match.alias,
        content: match.content,
        updated: match.updated,
        anchorMatch: { token: match.token, kind: match.kind, scopes: match.scopes },
        ...(trust?.verificationStatus ? { verificationStatus: trust.verificationStatus } : {}),
        ...(trust?.verificationStale && { verificationStale: true }),
        ...(trust?.sourceMetadata ? { sourceMetadata: trust.sourceMetadata } : {}),
    };
}

async function probeKnowledgeNamespace(
    client: Parameters<ToolActionHandler>[0]['client'],
    permMgr: Parameters<ToolActionHandler>[0]['permMgr'],
    parsed: SearchKnowledgeArgs,
): Promise<{
    exact: AnchorMatch[];
    exactStatus?: 'unique' | 'resolved_by_scope' | 'ambiguity_requires_context' | 'scan_incomplete_requires_retry';
    seeds: AnchorMatch[];
    trust: Map<string, AnchorTrustMetadata>;
    permissionFilteredCount: number;
    namespaceScanComplete: boolean;
}> {
    const namespace = await loadReadableAnchorNamespace(client, permMgr, parsed);
    const normalizedQuery = normalizeAnchorToken(parsed.query);
    let exact = anchorMatchesForToken(namespace.rows, normalizedQuery);
    const activeScopes = new Set((parsed.activeScopes ?? []).flatMap(splitAnchorTokens));
    let exactStatus: 'unique' | 'resolved_by_scope' | 'ambiguity_requires_context' | 'scan_incomplete_requires_retry' | undefined;
    if (exact.length > 0 && !namespace.complete) {
        exactStatus = 'scan_incomplete_requires_retry';
    } else if (exact.length === 1) {
        exactStatus = 'unique';
    } else if (exact.length > 1) {
        const scopes = await loadAnchorScopes(client, exact.map((item) => item.id));
        exact = exact.map((item) => ({ ...item, scopes: scopes.get(item.id) ?? [] }));
        const scoped = activeScopes.size > 0
            ? exact.filter((item) => item.scopes.some((scope) => activeScopes.has(scope)))
            : [];
        if (scoped.length === 1) {
            exact = scoped;
            exactStatus = 'resolved_by_scope';
        } else {
            exactStatus = 'ambiguity_requires_context';
        }
    }

    const seedById = new Map<string, AnchorMatch>();
    if (exact.length === 0) {
        const tokens = [...new Set(namespace.rows.flatMap((row) => [
            normalizeAnchorToken(readStringField(row, 'name')),
            ...splitAnchorTokens(readStringField(row, 'alias')),
        ]))]
            .filter((token) => token && token !== normalizedQuery && safeContainedAnchorToken(token) && normalizedQuery.includes(token))
            .sort((left, right) => right.length - left.length)
            .slice(0, 10);
        for (const token of tokens) {
            const matches = anchorMatchesForToken(namespace.rows, token);
            if (matches.length === 1 && !seedById.has(matches[0].id)) seedById.set(matches[0].id, matches[0]);
        }
    }
    let seeds = [...seedById.values()].slice(0, 10);
    exact = await hydrateAnchorContents(client, exact);
    seeds = await hydrateAnchorContents(client, seeds);
    const trustIds = [...new Set([...exact, ...seeds].map((item) => item.id))];
    const trust = await loadAnchorTrustMetadata(client, trustIds);
    return {
        exact,
        exactStatus,
        seeds,
        trust,
        permissionFilteredCount: namespace.permissionFilteredCount,
        namespaceScanComplete: namespace.complete,
    };
}

async function checkAnchors(
    client: Parameters<ToolActionHandler>[0]['client'],
    permMgr: Parameters<ToolActionHandler>[0]['permMgr'],
    parsed: SearchCheckAnchorArgs,
): Promise<ToolResult> {
    if (parsed.candidateKind === 'prior_art') {
        if (!parsed.projectId) throw new Error('核对先例锚点须指定 projectId。');
        const anchors = [...new Set(parsed.candidates.flatMap(candidate => {
            validatePriorArtDescriptor({ 'custom-prior-art-anchors': candidate });
            return readPriorArtAnchors(candidate);
        }))];
        if (anchors.length > 50) throw new Error('每次最多核对 50 个不同的先例锚点。');
        await permMgr.reload();
        return createJsonResult({
            projectId: parsed.projectId, anchors,
            priorArtAnchorVariants: await findPriorArtAnchorVariants(client, permMgr, parsed.projectId, anchors),
        });
    }
    const candidates = [...new Set(parsed.candidates.flatMap(splitAnchorTokens))];
    if (candidates.length === 0 || candidates.length > 50) throw new Error('候选按逗号拆分、去重后须有 1 至 50 个名称或别名。');
    const candidateSet = new Set(candidates);
    const excluded = new Set(parsed.excludeBlockIds ?? []);
    const activeScopes = new Set((parsed.activeScopes ?? []).flatMap(splitAnchorTokens));

    await permMgr.reload();
    const rawRows = await searchApi.querySQL(client, [
        "SELECT id, root_id, box, path, hpath, type, name, alias, content, EXISTS (SELECT 1 FROM attributes a WHERE a.block_id=blocks.id AND a.name='custom-verification-stale' AND a.value='true') AS verificationStale",
        'FROM blocks',
        "WHERE COALESCE(name, '') != '' OR COALESCE(alias, '') != ''",
        'LIMIT 10000',
    ].join(' '));
    const permissionFiltered = await filterItemsByPermission(client, rawRows, permMgr);
    const namespaceScanComplete = rawRows.length < 10000;
    const rows = permissionFiltered.items
        .filter((row): row is Record<string, unknown> => !!row && typeof row === 'object' && !Array.isArray(row))
        .filter((row) => typeof row.id === 'string' && !excluded.has(row.id));

    const matchedRows = rows.filter((row) => {
        const name = typeof row.name === 'string' ? normalizeAnchorToken(row.name) : '';
        const aliases = typeof row.alias === 'string' ? splitAnchorTokens(row.alias) : [];
        return candidateSet.has(name) || aliases.some((alias) => candidateSet.has(alias));
    });
    const matchedIds = matchedRows.map((row) => String(row.id));
    const scopeRows = matchedIds.length > 0
        ? await searchApi.querySQL(client, `SELECT block_id, value FROM attributes WHERE name = 'custom-anchor-scope' AND block_id IN (${sqlStringList(matchedIds)}) LIMIT 10000`)
        : [];
    const scopesByBlock = new Map<string, string[]>();
    for (const row of scopeRows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        const blockId = (row as Record<string, unknown>).block_id;
        if (typeof blockId !== 'string') continue;
        scopesByBlock.set(blockId, splitAnchorScopes((row as Record<string, unknown>).value));
    }

    const checks = candidates.map((candidate) => {
        const allTargets = matchedRows.flatMap((row) => {
            const id = String(row.id);
            const nameMatch = typeof row.name === 'string' && normalizeAnchorToken(row.name) === candidate;
            const aliasMatch = typeof row.alias === 'string' && splitAnchorTokens(row.alias).includes(candidate);
            if (!nameMatch && !aliasMatch) return [];
            return [{
                id,
                rootId: typeof row.root_id === 'string' ? row.root_id : undefined,
                hpath: typeof row.hpath === 'string' ? row.hpath : undefined,
                type: typeof row.type === 'string' ? row.type : undefined,
                name: typeof row.name === 'string' ? row.name : '',
                alias: typeof row.alias === 'string' ? row.alias : '',
                matchedFields: [nameMatch ? 'name' : null, aliasMatch ? 'alias' : null].filter(Boolean),
                scopes: scopesByBlock.get(id) ?? [],
                preview: typeof row.content === 'string' ? row.content.slice(0, 120) : '',
                ...(row.verificationStale && { verificationStale: true }),
            }];
        });
        const scopedTargets = activeScopes.size === 0
            ? []
            : allTargets.filter((target) => target.scopes.some((scope) => activeScopes.has(scope)));
        const resolvedTargetId = scopedTargets.length === 1 ? scopedTargets[0].id : undefined;
        const nameCollision = allTargets.some((target) => target.matchedFields.includes('name'));
        const status = allTargets.length === 0
            ? (namespaceScanComplete ? 'available' : 'scan_incomplete_requires_retry')
            : resolvedTargetId
                ? 'resolved_by_scope'
                : parsed.candidateKind === 'name' || nameCollision
                    ? 'collision_requires_adjudication'
                    : 'alias_multi_match_requires_context';
        return {
            candidate,
            candidateKind: parsed.candidateKind,
            status,
            targetCount: allTargets.length,
            returnedTargetCount: Math.min(allTargets.length, 10),
            ...(allTargets.length > 10 ? {
                targetsTruncated: true,
                hint: 'More than 10 targets matched. Re-run this single token with an active scope or use a read-only SQL audit before adjudication.',
            } : {}),
            ...(resolvedTargetId ? { resolvedTargetId } : {}),
            targets: allTargets.slice(0, 10),
        };
    });

    return createJsonResult({
        normalization: 'NFKC + trim + ASCII case-fold; alias separators: comma or Chinese comma',
        policy: {
            name: 'globally_unique_logical_address',
            alias: 'multi_match_allowed_but_must_be_adjudicated',
            scopedResolution: 'automatic only when exactly one candidate intersects activeScopes',
        },
        checks,
        availableCount: checks.filter((check) => check.status === 'available').length,
        collisionCount: checks.filter((check) => check.status !== 'available').length,
        namespaceScanComplete,
        namespaceScanLimit: 10000,
        ...(!namespaceScanComplete ? {
            warning: 'The readable name/alias namespace reached the 10,000-row safety limit. No unmatched candidate may be treated as available until the audit is narrowed or the action is upgraded for larger workspaces.',
        } : {}),
        permissionFilteredCount: permissionFiltered.removedCount,
        ...(permissionFiltered.removedCount > 0 ? { partial: true, reason: 'permission_filtered' } : {}),
    });
}

const LEXICAL_PROBE_PAGE_SIZE = 8;
const PRIOR_ART_PROJECT_WINDOWS = 4;
type SearchClient = Parameters<ToolActionHandler>[0]['client'];
type SearchPermissions = Parameters<ToolActionHandler>[0]['permMgr'];

async function knowledgeRelationProjection(
    client: Parameters<ToolActionHandler>[0]['client'],
    permMgr: Parameters<ToolActionHandler>[0]['permMgr'],
    includeRelations: boolean | undefined,
    ids: string[],
) {
    const [supersessions, relations, errata] = await Promise.allSettled([
        readKnowledgeSupersessions(client, permMgr, ids),
        includeRelations ? readKnowledgeRelations(client, permMgr, ids) : Promise.resolve(undefined),
        readKnowledgeErrata(client, permMgr, ids),
    ]);
    const errataByBlockId: Record<string, Array<{ erratumId: string; relationBlockId?: string }>> = {};
    if (errata.status === 'fulfilled') {
        for (const { targetId, ...entry } of errata.value.entries) (errataByBlockId[targetId] ??= []).push(entry);
    }
    return {
        ...(supersessions.status === 'fulfilled'
            ? { supersededBy: supersessions.value.byBlockId, supersessionWindow: { hasMore: supersessions.value.hasMore } }
            : { supersessionWindow: { status: 'unavailable' } }),
        ...(includeRelations ? { knowledgeRelations: relations.status === 'fulfilled' ? relations.value : { status: 'unavailable' } } : {}),
        ...(Object.keys(errataByBlockId).length && { errataByBlockId }),
        ...(errata.status === 'rejected' ? { errataWindow: { status: 'unavailable' } }
            : errata.value.hasMore ? { errataWindow: { hasMore: true } } : {}),
    };
}

async function projectPathsForPriorArt(client: SearchClient, permMgr: SearchPermissions, args: SearchKnowledgeArgs) {
    if (!args.projectId) return undefined;
    await permMgr.reload();
    const scopePaths = (args.paths ?? []).map(prefix => {
        const parent = prefix.replace(/\/$/, '');
        const column = prefix.startsWith('/') ? 'b.path' : '(b.box || b.path)';
        return `(${column} IN (${sqlStringList([prefix, `${parent}.sy`])})
            OR instr(${column}, '${escapeSqlString(parent)}/')=1)`;
    });
    const base = `SELECT DISTINCT b.box,b.path FROM attributes project JOIN blocks b ON b.id=project.block_id
        WHERE project.name IN ('custom-source-project-id','custom-knowledge-project-id') AND project.value='${escapeSqlString(args.projectId)}'
        AND ${atomProjectCondition(args.projectId, 'b.id')} ${excludedNotebookCondition(permMgr, 'b.box')}
        ${args.notebooks?.length ? `AND b.box IN (${sqlStringList(args.notebooks)})` : ''}
        ${scopePaths.length ? `AND (${scopePaths.join(' OR ')})` : ''}`;
    // 游标只记录查询边界。每次仍以当前权限、项目归属和请求范围重新过滤。
    const scope = createHash('sha256').update(JSON.stringify([
        base, args.query, args.types, args.subTypes, args.localOnly, Object.entries(permMgr.getAll?.() ?? {}).sort(),
    ])).digest('hex');
    let after: string[] = [];
    if (args.projectPathCursor) {
        try {
            const cursor = JSON.parse(Buffer.from(args.projectPathCursor, 'base64url').toString());
            if (cursor.scope !== scope || typeof cursor.box !== 'string' || !cursor.box ||
                typeof cursor.path !== 'string' || !cursor.path.startsWith('/')) throw Error();
            after = [cursor.box, cursor.path];
        } catch {
            throw Error('项目检索游标无效或查询、权限已变化，请从首窗重查。');
        }
    }
    const paths: string[] = [];
    let hasMore = false;
    let remaining: number | undefined;
    for (let window = 0; window < PRIOR_ART_PROJECT_WINDOWS; window++) {
        const page = await searchApi.querySQLWithMeta(client, `
            /* prior_art_project_paths */ SELECT box,path,COUNT(*) OVER() AS remaining FROM (${base})
            ${after.length ? `WHERE (box,path) > (${sqlStringList(after)})` : ''}
            ORDER BY box,path LIMIT ${PROJECT_PATH_WINDOW + 1}`);
        const rows = page.rows.slice(0, PROJECT_PATH_WINDOW) as AnchorNamespaceRow[];
        hasMore = page.kernelTruncated || page.rows.length > PROJECT_PATH_WINDOW;
        const last = rows[rows.length - 1];
        if (!last) {
            if (hasMore) throw Error('项目路径查询被截断，无法取得续查边界。');
            remaining = 0;
            break;
        }
        const readable = rows.filter(row => row?.box && row.path && permMgr.canRead(String(row.box)) && knowledgePathInRequestedScope(row, args));
        paths.push(...readable.map(row => `${row.box}${row.path}`));
        remaining = typeof last.remaining === 'number' && rows.length === readable.length ? Math.max(0, last.remaining - rows.length) : undefined;
        if (!hasMore) break;
        if (!readable.includes(last) || (after[0] === last.box && after[1] === last.path)) {
            throw Error('项目路径范围发生变化，请重新查询。');
        }
        after = [String(last.box), String(last.path)];
    }
    return { paths, hasMore, remaining, nextProjectPathCursor: hasMore
        ? Buffer.from(JSON.stringify({ scope, box: after[0], path: after[1] })).toString('base64url') : undefined };
}

const priorWarningTypes = new Set(['warning', 'constraint', 'boundary']);

function hasVerifiedPriorEvidence(metadata?: AnchorTrustMetadata): boolean {
    return Boolean(metadata?.verificationEvidence?.trim() && !metadata.verificationStale
        && !isPriorArtArchivePending(metadata.sourceArchiveState)
        && ['execution-verified', 'evidence-verified'].includes(metadata.verificationStatus ?? ''));
}

function hasRecordedPriorCheck(metadata?: AnchorTrustMetadata): boolean {
    return !metadata?.verificationStale && (metadata?.verificationStatus === 'source-checked' || hasVerifiedPriorEvidence(metadata));
}

function priorArtSummary(row: AnchorNamespaceRow & AnchorTrustMetadata, viaRelation?: Array<{ fromId: string; relationBlockId: string }>) {
    return {
        id: readStringField(row, 'id'),
        rootId: readStringField(row, 'rootId', 'root_id'),
        hpath: readStringField(row, 'hpath'),
        name: readStringField(row, 'name'),
        atomType: row.atomType,
        verificationStatus: row.verificationStatus,
        ...(row.sourceArchiveState && { sourceArchiveState: row.sourceArchiveState }),
        ...(isPriorArtArchivePending(row.sourceArchiveState) && { priorArtReview: 'archive_pending' }),
        ...(row.priorArtAnchors?.length && { priorArtAnchors: row.priorArtAnchors }),
        preview: redactText(readStringField(row, 'content')).content.slice(0, 180),
        ...(viaRelation?.length ? { viaRelation } : {}),
    };
}

async function groupPriorArt(client: SearchClient, permMgr: SearchPermissions, args: SearchKnowledgeArgs,
    matches: AnchorNamespaceRow[], trust: Map<string, AnchorTrustMetadata>, precedents: AnchorNamespaceRow[], pageSize: number) {
    const recorded = matches.flatMap(row => {
        const metadata = trust.get(readStringField(row, 'id'));
        return hasRecordedPriorCheck(metadata) ? [{ ...row, ...metadata }] : [];
    });
    const guards = new Map(recorded.filter(row => priorWarningTypes.has(row.atomType ?? '')).map(row => [readStringField(row, 'id'), row]));
    const decisions = recorded.filter(row => row.atomType === 'decision');
    const sourceIds = new Set(recorded.map(row => readStringField(row, 'id')));
    const linked = new Map<string, Array<{ fromId: string; relationBlockId: string }>>();
    let relationWindow: { status: 'read' | 'unavailable'; hasMore?: boolean; hasUnresolvedLegacy?: boolean } = { status: 'read', hasMore: false };
    try {
        const result = await readKnowledgeRelations(client, permMgr, [...sourceIds], 'constrained-by');
        relationWindow = { status: 'read', hasMore: result.hasMore, hasUnresolvedLegacy: result.hasUnresolvedLegacy };
        const links = result.edges.filter(edge => edge.kind === 'constrained-by' && sourceIds.has(edge.fromId));
        const ids = [...new Set(links.map(edge => edge.toId))];
        if (ids.length) {
            const blocks = await searchApi.querySQL(client, `
                /* prior_art_guard_targets */ SELECT id, root_id, box, path, hpath, name, substr(content,1,180) AS content
                FROM blocks WHERE id IN (${sqlStringList(ids)}) LIMIT ${ids.length}
            `) as AnchorNamespaceRow[];
            const readable = blocks.filter(row => row?.box && ids.includes(readStringField(row, 'id'))
                && permMgr.canRead(String(row.box)) && knowledgePathInRequestedScope(row, args));
            const guardTrust = await loadAnchorTrustMetadata(client, readable.map(row => readStringField(row, 'id')), true);
            for (const row of readable) {
                const id = readStringField(row, 'id');
                const metadata = guardTrust.get(id);
                if (!priorWarningTypes.has(metadata?.atomType ?? '') || !hasRecordedPriorCheck(metadata)) continue;
                if (!guards.has(id)) guards.set(id, { ...row, ...metadata });
                linked.set(id, links.filter(edge => edge.toId === id).map(({ fromId, relationBlockId }) => ({ fromId, relationBlockId })));
            }
        }
    } catch {
        relationWindow = { status: 'unavailable' };
    }
    const isPrecedent = (row: AnchorNamespaceRow) => row.atomType !== 'decision' && !priorWarningTypes.has(String(row.atomType ?? ''));
    const verifiedPrecedents = precedents.filter(isPrecedent);
    const sourceChecked = recorded.filter(row => row.verificationStatus === 'source-checked' && !isPriorArtArchivePending(row.sourceArchiveState));
    const sourceCheckedPrecedents = sourceChecked.filter(isPrecedent);
    const precedentPage = verifiedPrecedents.slice(0, pageSize);
    const sourceCheckedPage = sourceCheckedPrecedents.slice(0, pageSize);
    const supersessionIds = [...guards.keys(), ...[...decisions, ...precedentPage, ...sourceCheckedPage].map(row => readStringField(row, 'id'))];
    const supersessions = await readKnowledgeSupersessions(client, permMgr, supersessionIds).catch(() => undefined);
    const superseded = supersessions?.byBlockId ?? {};
    const warnings = [...guards.entries()].filter(([id]) => !superseded[id]?.length)
        .map(([id, row]) => priorArtSummary(row, linked.get(id)));
    const activeDecisions = decisions.filter(row => !superseded[readStringField(row, 'id')]?.length)
        .map(row => priorArtSummary(row));
    const summarizePrecedent = (row: AnchorNamespaceRow) => {
        const supersededBy = superseded[readStringField(row, 'id')];
        return { ...priorArtSummary(row), ...(supersededBy?.length ? { supersededBy } : {}) };
    };
    const pendingArchive = matches.flatMap(row => {
        const metadata = trust.get(readStringField(row, 'id'));
        return isPriorArtArchivePending(metadata?.sourceArchiveState) ? [priorArtSummary({ ...row, ...metadata })] : [];
    });
    // 线索沿用已过滤的候选窗口，不参与先例排序、证据覆盖或置信度。
    const leads = matches.flatMap(row => {
        const metadata = trust.get(readStringField(row, 'id'));
        if (readStringField(row, 'type') === 'av' || hasRecordedPriorCheck(metadata)
            || isPriorArtArchivePending(metadata?.sourceArchiveState)) return [];
        return [{
            ...priorArtSummary({ ...row, ...metadata }),
            reviewRequired: true,
            reason: metadata?.verificationStale ? 'stale' : metadata?.verificationStatus ? 'insufficient_evidence' : 'unchecked',
        }];
    });
    const claimCheck = await findPriorArtDuplicateClaims(client, permMgr, matches.flatMap(row => {
        const id = readStringField(row, 'id');
        const info = trust.get(id);
        const projectId = info?.projectId || info?.sourceProjectId;
        return id && projectId && !(info?.projectId && info.sourceProjectId && info.projectId !== info.sourceProjectId)
            && info?.priorArtAnchors?.length ? [{ id, projectId, anchors: info.priorArtAnchors }] : [];
    })).catch(() => ({ complete: false, findings: [] }));
    return {
        precedents: precedentPage.map(summarizePrecedent),
        sourceCheckedPrecedents: sourceCheckedPage.map(summarizePrecedent),
        recordedSourceCheckedCandidates: sourceChecked.length,
        excludedUnverified: matches.length - recorded.length,
        unverifiedLeads: leads.slice(0, pageSize),
        unverifiedLeadCount: leads.length,
        leadBasis: '待核线索仅供定位原块，回读来源并核实适用范围前不可作为已验证先例。',
        warnings: warnings.slice(0, pageSize),
        decisions: activeDecisions.slice(0, pageSize),
        ...(pendingArchive.length && { pendingArchive: pendingArchive.slice(0, pageSize) }),
        ...(claimCheck.findings.length && { claimDiagnostics: claimCheck.findings.slice(0, pageSize) }),
        ...(claimCheck.complete === false || claimCheck.findings.length > pageSize ? { claimDiagnosticsPartial: true } : {}),
        groupTruncated: {
            unverifiedLeads: leads.length > pageSize,
            precedents: verifiedPrecedents.length > pageSize,
            sourceCheckedPrecedents: sourceCheckedPrecedents.length > pageSize,
            warnings: warnings.length > pageSize,
            decisions: activeDecisions.length > pageSize,
            ...(pendingArchive.length > pageSize && { pendingArchive: true }),
        },
        relationWindow,
        supersessionWindow: supersessions ? { status: 'read', hasMore: supersessions.hasMore } : { status: 'unavailable' },
        decisionBasis: '裁决候选须回读原块，确认其稿件、排除条件与适用范围。',
    };
}

/**
 * 词汇预检层：在语义外发之前先做一次本地关键词 fulltext 探测。
 * 只有当某个可读块同时包含全部查询词元时才就地返回，
 * 让"精确词检索"不付出嵌入调用成本；否则返回 null 继续走语义分支。
 */
async function tryLexicalFirstResolution(
    client: Parameters<ToolActionHandler>[0]['client'],
    permMgr: Parameters<ToolActionHandler>[0]['permMgr'],
    parsed: SearchKnowledgeArgs,
): Promise<{ local?: ToolResult; fallback?: Awaited<ReturnType<typeof keywordSearchWithFallback>>['fallback'] }> {
    if (parsed.lexicalFirst === false) return {};
    if (parsed.notebooks?.length) return {};
    if (parsed.subTypes && Object.keys(parsed.subTypes).length > 0) return {};
    // 预检必须完全容错：探测端点的任何失败都不能破坏 knowledge 主路径。
    try {
        const { result: probe, fallback } = await keywordSearchWithFallback(client, {
            query: parsed.query,
            method: 0,
            page: 1,
            pageSize: LEXICAL_PROBE_PAGE_SIZE,
            ...(parsed.types ? { types: resolveTypeRecord(parsed.types) } : {}),
            ...(parsed.paths ? { paths: parsed.paths } : {}),
        }, result => !!filterFullTextSearchResultByPermission(result, permMgr).blocks?.length);
        const filteredProbe = filterFullTextSearchResultByPermission(probe ?? { blocks: [] }, permMgr) as unknown as Record<string, unknown>;
        const probeBlocks = Array.isArray(filteredProbe.blocks)
            ? filteredProbe.blocks.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
            : [];
        const lexicalHit = probeBlocks.find(block => searchCoverage(parsed.query, [block]).confidence === 'strong');
        const localFallback = fallback?.status === 'applied' && probeBlocks.length > 0;
        if (!lexicalHit && !localFallback) return { fallback };
        const blocks = normalizeSearchBlocksForAi(lexicalHit ? [lexicalHit] : probeBlocks);
        const collapsed = parsed.dedupe === false ? { data: blocks, duplicatesCollapsed: 0 }
            : await collapseFulltextDuplicates(client, permMgr, blocks);
        const { data: allCandidates, ...duplicates } = collapsed;
        const data = allCandidates.slice(0, parsed.pageSize ?? 10);
        return { local: createJsonResult({
            query: parsed.query,
            retrievalMode: localFallback ? 'lexical_or_fallback' : 'lexical_exact',
            resolutionStatus: lexicalHit ? 'local_fulltext_all_tokens' : 'local_fulltext_partial_tokens',
            ...searchCoverage(parsed.query, data),
            ...(fallback ? { keywordFallback: fallback } : {}),
            ...duplicates,
            data,
            ...await knowledgeRelationProjection(client, permMgr, parsed.includeRelations, data
                .map(block => readStringField(block as Record<string, unknown>, 'id'))),
            showing: data.length,
            total: typeof filteredProbe.matchedBlockCount === 'number' ? filteredProbe.matchedBlockCount : data.length,
            permissionFilteredCount: typeof filteredProbe.filteredOutBlockCount === 'number' ? filteredProbe.filteredOutBlockCount as number : 0,
            dataEgress: false,
            externalCost: false,
            egressAvoided: true,
            retrievalProtocol: ['local_keyword_fulltext', localFallback ? 'literal_token_or' : 'all_token_coverage', 'permission_filter'],
            hint: localFallback ? '原关键字查询首窗为空，已按可读词元回退。需要更广召回时可选择混合检索。'
                : '查询词在一个可读块中同时出现。需要更广召回时可选择混合检索。',
        }) };
    } catch {
        return {};
    }
}

async function knowledgeSearch(
    client: Parameters<ToolActionHandler>[0]['client'],
    permMgr: Parameters<ToolActionHandler>[0]['permMgr'],
    parsed: SearchKnowledgeArgs,
): Promise<ToolResult> {
    const pageSize = parsed.pageSize ?? 10;
    const priorArt = parsed.retrievalMode === 'prior_art';
    const hybrid = priorArt || parsed.retrievalMode === 'hybrid';
    if (parsed.projectId && !priorArt) throw new Error('顶层 projectId 供 prior_art 使用。目录查询请使用 catalog.projectId。');
    if (parsed.catalog) {
        if (parsed.notebooks?.length || parsed.paths?.length || parsed.activeScopes?.length || parsed.types
            || parsed.subTypes || parsed.rerank
            || (parsed.retrievalMode && parsed.retrievalMode !== 'auto')) {
            throw new Error('知识目录查询使用已登记目录和字段范围，请将其他块检索条件放到后续回读。');
        }
        const config = await loadToolConfigFromApiFileWithStatus(client);
        const result = config.ok && config.config.av.enabled && config.config.av.actions.render
            ? await readProjectKnowledgeCatalog(client, permMgr, { ...parsed.catalog, limit: pageSize })
            : { status: 'catalog_unavailable', candidates: [] };
        const { candidates, ...catalog } = result;
        const data = candidates.map(candidate => ({ id: candidate.blockId, ...candidate }));
        if (parsed.includeContext && data.length) await attachKnowledgeContext(client, permMgr, data).catch(() => undefined);
        return createJsonResult({
            query: parsed.query,
            retrievalMode: 'project_catalog',
            catalog,
            data,
            ...searchCoverage(parsed.query, data, false),
            showing: data.length,
            truncated: 'hasMore' in catalog && catalog.hasMore === true,
            dataEgress: false,
            externalCost: false,
            ...await knowledgeRelationProjection(client, permMgr, parsed.includeRelations, data.map(row => row.id)),
        });
    }
    const candidateSize = parsed.candidateSize ?? Math.min(Math.max(pageSize * 3, 20), 100);
    const projectScope = await projectPathsForPriorArt(client, permMgr, parsed);
    const namespace = parsed.namespaceMode === 'off'
        ? { exact: [], seeds: [], trust: new Map<string, AnchorTrustMetadata>(), permissionFilteredCount: 0, namespaceScanComplete: true }
        : await probeKnowledgeNamespace(client, permMgr, parsed);
    if (!priorArt && namespace.exact.length > 0 && (namespace.exactStatus === 'ambiguity_requires_context' || namespace.exactStatus === 'scan_incomplete_requires_retry')) {
        const data = namespace.exact.slice(0, pageSize).map((item) => namespaceResultItem(item, namespace.trust.get(item.id)));
        return createJsonResult({
            query: parsed.query,
            retrievalMode: 'namespace_ambiguous',
            resolutionStatus: namespace.exactStatus,
            data,
            ...searchCoverage(parsed.query, data),
            confidence: 'weak',
            showing: data.length,
            candidateCount: namespace.exact.length,
            truncated: namespace.exact.length > data.length,
            namespaceScanComplete: namespace.namespaceScanComplete,
            permissionFilteredCount: namespace.permissionFilteredCount,
            dataEgress: false,
            externalCost: false,
            hint: namespace.exactStatus === 'scan_incomplete_requires_retry'
                ? 'The readable namespace reached its safety limit, so uniqueness is unproven. No target was selected and semantic search was intentionally skipped.'
                : 'The exact anchor maps to multiple readable blocks. Supply activeScopes or inspect the candidates; no target was selected and semantic search was intentionally skipped.',
        });
    }
    if (!priorArt && namespace.exact.length === 1 && namespace.exactStatus) {
        const match = namespace.exact[0];
        const data = [namespaceResultItem(match, namespace.trust.get(match.id))];
        return createJsonResult({
            query: parsed.query,
            retrievalMode: 'namespace_exact',
            resolutionStatus: namespace.exactStatus,
            matchedAnchor: { token: match.token, kind: match.kind, status: namespace.exactStatus },
            data,
            ...searchCoverage(parsed.query, data),
            ...await knowledgeRelationProjection(client, permMgr, parsed.includeRelations, [match.id]),
            showing: 1,
            namespaceScanComplete: namespace.namespaceScanComplete,
            permissionFilteredCount: namespace.permissionFilteredCount,
            dataEgress: false,
            externalCost: false,
            retrievalProtocol: ['namespace_probe', 'deterministic_resolution', 'trust_metadata'],
            hint: 'A unique readable name/alias resolved locally. Verify updated and trust metadata before treating the block as current evidence.',
        });
    }
    const lexicalProbe = hybrid || parsed.retrievalMode === 'semantic'
        ? {} : await tryLexicalFirstResolution(client, permMgr, parsed);
    if (lexicalProbe.local) return lexicalProbe.local;
    const seeds = priorArt ? [...namespace.exact, ...namespace.seeds] : namespace.seeds;
    const seedCandidates = seeds.map(item => namespaceResultItem(item, namespace.trust.get(item.id)));
    const retrievalMode = priorArt ? 'prior_art' : hybrid ? 'hybrid' : seeds.length ? 'namespace_seeded_semantic' : 'semantic_fallback';
    const semantic = projectScope && !projectScope.paths.length ? {
        blocks: [], matchedBlockCount: 0,
        metadata: { retrievalDiagnostics: { reason: 'no_readable_project_paths' }, channelCandidateCounts: { semantic: 0, keyword: 0 } },
    } : await retrieveKnowledgeCandidates(client, permMgr, projectScope ? { ...parsed, paths: projectScope.paths } : parsed, candidateSize);
    const filteredSemantic = filterFullTextSearchResultByPermission(semantic, permMgr) as unknown as Record<string, unknown>;
    const semanticBlocks = Array.isArray(filteredSemantic.blocks)
        ? filteredSemantic.blocks.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
        : [];
    const semanticIds = semanticBlocks.map((item) => readStringField(item, 'id')).filter(Boolean);
    const permissionFilteredCount = typeof filteredSemantic.filteredOutBlockCount === 'number'
        ? filteredSemantic.filteredOutBlockCount as number
        : 0;
    if (semanticIds.length === 0 && !priorArt) {
        const seedData = seedCandidates.slice(0, pageSize);
        const semanticTimedOut = 'semantic' in semantic.metadata.retrievalDiagnostics
            && semantic.metadata.retrievalDiagnostics.semantic === 'timeout_degraded';
        return createJsonResult({
            query: parsed.query,
            retrievalMode,
            ...semantic.metadata,
            ...(lexicalProbe.fallback ? { keywordFallback: lexicalProbe.fallback } : {}),
            namespaceSeeds: namespace.seeds.map((item) => ({ id: item.id, token: item.token, kind: item.kind })),
            data: seedData,
            ...searchCoverage(parsed.query, seedData),
            duplicatesCollapsed: 0,
            ...await knowledgeRelationProjection(client, permMgr, parsed.includeRelations, seedData.map((item) => readStringField(item, 'id'))),
            semanticCandidateCount: semantic.metadata.channelCandidateCounts.semantic,
            ...(parsed.retrievalMode === 'hybrid' ? { hybridCandidateCount: 0 } : {}),
            candidateCounts: { recalledBlocks: 0, namespaceSeeds: namespace.seeds.length, resolvedTargets: 0,
                beforeDeduplication: namespace.seeds.length, afterDeduplication: namespace.seeds.length },
            deduplicatedCount: namespace.seeds.length,
            showing: seedData.length,
            truncated: namespace.seeds.length > seedData.length,
            permissionFilteredCount: permissionFilteredCount + namespace.permissionFilteredCount,
            dataEgress: true,
            externalCost: true,
            hint: semanticTimedOut ? '向量召回超时。仅返回本次可读的命名锚点和关键词结果。'
                : seedData.length > 0
                ? 'Semantic discovery produced no readable candidates; only deterministic namespace seeds are shown.'
                : 'Semantic discovery produced no readable candidates. Verify the embedding index and broaden the query or scope.',
        });
    }

    const referenceRows = (semanticIds.length ? await searchApi.querySQL(
        client,
        `SELECT block_id, def_block_id FROM refs WHERE block_id IN (${sqlStringList(semanticIds)}) LIMIT 500`,
    ) : []) as Array<Record<string, unknown>>;
    const referencedTargets = new Map<string, string[]>();
    for (const row of referenceRows) {
        const blockId = readStringField(row, 'block_id');
        const targetId = readStringField(row, 'def_block_id');
        if (!blockId || !targetId) continue;
        const targets = referencedTargets.get(blockId) ?? [];
        if (!targets.includes(targetId)) targets.push(targetId);
        referencedTargets.set(blockId, targets);
    }

    const allBlockIds = [...new Set([...semanticIds, ...referenceRows.map((row) => readStringField(row, 'def_block_id')).filter(Boolean)])];
    const blockRowsRaw = allBlockIds.length ? await searchApi.querySQL(
        client,
        `SELECT id, root_id, box, path, hpath, type, subtype, name, alias, content, markdown,
            EXISTS (SELECT 1 FROM attributes a WHERE a.block_id=blocks.id AND a.name='custom-verification-status') AS governed,
            EXISTS (SELECT 1 FROM attributes a WHERE a.block_id=blocks.id AND a.name='custom-verification-stale' AND a.value='true') AS verificationStale
            FROM blocks WHERE id IN (${sqlStringList(allBlockIds)})
            ${parsed.projectId ? `AND ${atomProjectCondition(parsed.projectId, 'blocks.id')}` : ''} LIMIT 500`,
    ) : [];
    const blockRowsPermission = await filterItemsByPermission(client, blockRowsRaw, permMgr);
    const blockRows = blockRowsPermission.items.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object');
    const blockById = new Map(blockRows.map((row) => [readStringField(row, 'id'), row]));
    for (const semanticBlock of semanticBlocks) {
        const id = readStringField(semanticBlock, 'id');
        if (!parsed.projectId && !blockById.has(id)) blockById.set(id, semanticBlock);
    }

    type AccumulatedCandidate = {
        targetId: string;
        semanticRank: number;
        sourceResultIds: string[];
        collapsedReferenceCount: number;
    };
    const accumulated = new Map<string, AccumulatedCandidate>();
    semanticBlocks.forEach((semanticBlock, index) => {
        const sourceId = readStringField(semanticBlock, 'id');
        if (projectScope && !projectScope.paths.includes(`${readStringField(semanticBlock, 'box', 'notebook')}${readStringField(semanticBlock, 'path')}`)) return;
        const sourceMeta = blockById.get(sourceId) ?? semanticBlock;
        const sourceHasName = readStringField(sourceMeta, 'name').trim().length > 0;
        const rawTargets = sourceHasName
            ? [sourceId]
            : (referencedTargets.get(sourceId)?.length ? referencedTargets.get(sourceId)! : [sourceId]);
        // A readable reference can point at a block in a restricted notebook.
        // Only expand targets whose block metadata survived permission filtering;
        // otherwise the target ID itself would become an ownership side channel.
        const targets = rawTargets.filter((targetId) => blockById.has(targetId));
        for (const targetId of targets) {
            if (priorArt && !namespaceRowInRequestedScope(blockById.get(targetId)!, parsed)) continue;
            const current = accumulated.get(targetId) ?? {
                targetId,
                semanticRank: index + 1,
                sourceResultIds: [],
                collapsedReferenceCount: 0,
            };
            if (!current.sourceResultIds.includes(sourceId)) current.sourceResultIds.push(sourceId);
            if (targetId !== sourceId) current.collapsedReferenceCount += 1;
            current.semanticRank = Math.min(current.semanticRank, index + 1);
            accumulated.set(targetId, current);
        }
    });

    const ordered = [...accumulated.values()].sort((left, right) => {
        if (hybrid && left.semanticRank !== right.semanticRank) return left.semanticRank - right.semanticRank;
        const leftNamed = readStringField(blockById.get(left.targetId) ?? {}, 'name').trim().length > 0;
        const rightNamed = readStringField(blockById.get(right.targetId) ?? {}, 'name').trim().length > 0;
        if (leftNamed !== rightNamed) return leftNamed ? -1 : 1;
        return left.semanticRank - right.semanticRank;
    });
    const targetIds = ordered.map((item) => item.targetId);
    const relatedByTarget = new Map<string, Array<{ id: string; hpath: string; title: string }>>();
    if ((parsed.includeRelatedDocuments ?? !priorArt) && targetIds.length > 0) {
        const relatedRowsRaw = await searchApi.querySQL(client, [
            'SELECT r.def_block_id AS target_id, src.root_id AS source_root_id, src.box AS box,',
            'root.hpath AS source_hpath, root.content AS source_title',
            'FROM refs r JOIN blocks src ON src.id = r.block_id JOIN blocks root ON root.id = src.root_id',
            `WHERE r.def_block_id IN (${sqlStringList(targetIds)})`,
            'GROUP BY r.def_block_id, src.root_id, src.box, root.hpath, root.content LIMIT 500',
        ].join(' '));
        const relatedRowsPermission = await filterItemsByPermission(client, relatedRowsRaw, permMgr);
        for (const rowValue of relatedRowsPermission.items) {
            if (!rowValue || typeof rowValue !== 'object') continue;
            const row = rowValue as Record<string, unknown>;
            const targetId = readStringField(row, 'target_id');
            const sourceRootId = readStringField(row, 'source_root_id');
            if (!targetId || !sourceRootId) continue;
            const items = relatedByTarget.get(targetId) ?? [];
            if (!items.some((item) => item.id === sourceRootId)) {
                items.push({
                    id: sourceRootId,
                    hpath: readStringField(row, 'source_hpath'),
                    title: readStringField(row, 'source_title'),
                });
            }
            relatedByTarget.set(targetId, items);
        }
    }

    const semanticData = ordered.map((item) => {
        const row = blockById.get(item.targetId) ?? {};
        if (!item.sourceResultIds.includes(item.targetId) && semanticIds.includes(item.targetId)) {
            item.sourceResultIds.push(item.targetId);
        }
        return {
            id: item.targetId,
            rootId: readStringField(row, 'root_id', 'rootID'),
            box: readStringField(row, 'box', 'notebook'),
            hpath: readStringField(row, 'hpath', 'hPath'),
            path: readStringField(row, 'path'),
            type: readStringField(row, 'type'),
            name: readStringField(row, 'name'),
            alias: readStringField(row, 'alias'),
            content: readStringField(row, 'content', 'markdown'),
            ...(row.verificationStale && { verificationStale: true }),
            ...(hybrid ? { fusionRank: item.semanticRank } : { semanticRank: item.semanticRank }),
            ...(hybrid ? { retrievalSources: [...new Set(semanticBlocks
                .filter((block) => item.sourceResultIds.includes(readStringField(block, 'id')))
                .flatMap((block) => Array.isArray(block.retrievalSources) ? block.retrievalSources as string[] : []))] } : {}),
            collapsedReferenceCount: item.collapsedReferenceCount,
            sourceResultIds: item.sourceResultIds,
            relatedDocuments: relatedByTarget.get(item.targetId) ?? [],
        };
    });
    const seenIds = new Set<string>();
    const uniqueCandidates = [...seedCandidates, ...semanticData].filter((item) => {
        const id = readStringField(item, 'id');
        if (!id || seenIds.has(id)) return false;
        seenIds.add(id);
        return true;
    });
    const trust = priorArt ? await loadAnchorTrustMetadata(client, [...seenIds], true) : undefined;
    const eligible = trust ? uniqueCandidates.flatMap(item => {
        const metadata = trust.get(readStringField(item, 'id'));
        return hasVerifiedPriorEvidence(metadata) ? [{ ...item, ...metadata }] : [];
    }) : uniqueCandidates;
    const verifiedContent = new Map(blockRows.filter(row => !row.governed)
        .map(row => [readStringField(row, 'id'), readStringField(row, 'content')]));
    const { data: candidates, duplicatesCollapsed } = parsed.dedupe === false
        ? { data: eligible, duplicatesCollapsed: 0 }
        : textDuplicates(eligible, verifiedContent);
    let contextStatus: Record<string, unknown> | undefined;
    if (parsed.includeContext || parsed.rerank) {
        try {
            await attachKnowledgeContext(client, permMgr, candidates);
            const attachedCount = candidates.slice(0, 20).filter((item) => 'context' in item).length;
            contextStatus = { status: attachedCount > 0 ? 'attached' : 'unavailable', attachedCount, candidateLimit: 20 };
        } catch { contextStatus = { status: 'unavailable' }; }
    }
    const rerankStatus = parsed.rerank ? await rerankKnowledgeCandidates(client, permMgr, parsed.query, candidates) : undefined;
    if (priorArt) {
        const verificationPriority = (row: AnchorNamespaceRow) => row.verificationStatus === 'evidence-verified' ? 1 : 0;
        candidates.sort((left, right) => verificationPriority(right) - verificationPriority(left));
    }
    const data = candidates.slice(0, pageSize).map((item, index) => ({ ...item, deduplicatedRank: index + 1 }));
    const priorArtGroups = trust ? await groupPriorArt(client, permMgr, parsed, uniqueCandidates, trust, candidates, pageSize) : undefined;
    const coverage = priorArtGroups ? {
        moreProjectPaths: !!projectScope?.hasMore,
        continuedFromCursor: !!parsed.projectPathCursor,
        namespaceIncomplete: !namespace.namespaceScanComplete,
        channelFailure: 'partial' in semantic.metadata && !!semantic.metadata.partial,
        keywordTruncated: 'keywordWindow' in semantic.metadata && !!semantic.metadata.keywordWindow?.truncated,
        groupTruncated: Object.values(priorArtGroups.groupTruncated).some(Boolean),
        relationIncomplete: priorArtGroups.relationWindow.status !== 'read' || !!priorArtGroups.relationWindow.hasMore
            || !!priorArtGroups.relationWindow.hasUnresolvedLegacy,
        supersessionIncomplete: priorArtGroups.supersessionWindow.status !== 'read' || !!priorArtGroups.supersessionWindow.hasMore,
        claimDiagnosticsPartial: !!priorArtGroups.claimDiagnosticsPartial,
        resultTruncated: candidates.length > data.length,
    } : undefined;
    const priorArtResults = priorArtGroups ? [
        ...priorArtGroups.precedents, ...priorArtGroups.sourceCheckedPrecedents, ...priorArtGroups.warnings, ...priorArtGroups.decisions,
        ...(priorArtGroups.pendingArchive ?? []),
    ] : [];
    return createJsonResult({
        query: parsed.query,
        retrievalMode,
        ...semantic.metadata,
        ...(lexicalProbe.fallback ? { keywordFallback: lexicalProbe.fallback } : {}),
        ...(contextStatus ? { contextStatus } : {}),
        ...(rerankStatus ? { rerank: rerankStatus } : {}),
        namespaceSeeds: namespace.seeds.map((item) => ({ id: item.id, token: item.token, kind: item.kind })),
        data,
        ...searchCoverage(parsed.query, [...data, ...priorArtResults.map(row => ({ name: row.name, content: row.preview }))]),
        duplicatesCollapsed,
        ...(coverage ? { coverage, ...(Object.values(coverage).some(Boolean) ? { partial: true } : {}) } : {}),
        ...(priorArt ? { priorArt: {
            reviewedWindow: uniqueCandidates.length,
            recordedVerifiedCandidates: eligible.length,
            evidenceBasis: '已登记的核验状态及凭据，使用前须回读凭据和原块。',
            sourceCheckedBasis: '此组仅登记了来源核对，尚缺执行或证据核验。',
            scope: {
                projectId: parsed.projectId, notebooks: parsed.notebooks, paths: parsed.paths,
                ...(projectScope ? {
                    searchedProjectPathCount: projectScope.paths.length, projectPathWindowTruncated: projectScope.hasMore,
                    remainingProjectPathCount: projectScope.remaining, nextProjectPathCursor: projectScope.nextProjectPathCursor,
                } : {}),
            },
            noveltyEstablished: false,
            ...priorArtGroups,
        } } : {}),
        ...await knowledgeRelationProjection(client, permMgr, parsed.includeRelations,
            [...data.map(item => readStringField(item, 'id')), ...priorArtResults.map(row => row.id)]),
        semanticCandidateCount: semantic.metadata.channelCandidateCounts.semantic,
        ...(hybrid ? { hybridCandidateCount: semanticBlocks.length } : {}),
        candidateCounts: { recalledBlocks: semanticBlocks.length, namespaceSeeds: seedCandidates.length, resolvedTargets: semanticData.length,
            beforeDeduplication: seedCandidates.length + semanticData.length, afterDeduplication: candidates.length },
        deduplicatedCount: candidates.length,
        showing: data.length,
        truncated: candidates.length > data.length,
        permissionFilteredCount: permissionFilteredCount + blockRowsPermission.removedCount + namespace.permissionFilteredCount,
        dataEgress: !parsed.localOnly && (!projectScope || projectScope.paths.length > 0 || !!parsed.rerank),
        externalCost: !parsed.localOnly && (!projectScope || projectScope.paths.length > 0 || !!parsed.rerank),
        retrievalProtocol: parsed.localOnly ? ['namespace_probe', 'keyword_recall', 'reference_collapse'] : hybrid
            ? ['namespace_probe', 'keyword_recall', 'semantic_discovery', 'reciprocal_rank_fusion', 'reference_collapse']
            : namespace.seeds.length > 0
            ? ['namespace_probe', 'namespace_seed', 'semantic_discovery', 'reference_collapse', 'named_atom_confirmation', 'related_document_expansion']
            : ['namespace_probe', 'semantic_discovery', 'reference_collapse', 'named_atom_confirmation', 'related_document_expansion'],
        hint: projectScope?.hasMore ? '项目范围尚未查完。保持查询条件，用 priorArt.scope.nextProjectPathCursor 作为 projectPathCursor 继续。'
            : priorArtGroups?.unverifiedLeadCount ? '另有待核线索，见 priorArt.unverifiedLeads。置信度不含这些线索，不能据此判定新颖性。'
            : priorArt ? '匹配强度只反映词项覆盖。请按组回读原块和核验凭据，空结果不足以支持新颖性结论。'
            : 'Semantic results are candidates, not evidence. Read the returned block by stable ID and verify its source/verification attributes before reuse.',
    });
}

function applyFulltextParentIdFilter(normalizedObj: Record<string, unknown>, parentId: string): void {
    if (!Array.isArray(normalizedObj.blocks)) return;
    const pid = parentId;
    normalizedObj.blocks = (normalizedObj.blocks as Array<Record<string, unknown>>).filter((block) =>
        block.rootID === pid || block.root_id === pid || block.parent_id === pid || block.parentID === pid,
    );
    normalizedObj.matchedBlockCount = (normalizedObj.blocks as unknown[]).length;
    normalizedObj.parentIdFilter = pid;
}

function applyFulltextHasTagsFilter(normalizedObj: Record<string, unknown>, hasTags: boolean): void {
    if (!Array.isArray(normalizedObj.blocks)) return;
    normalizedObj.blocks = (normalizedObj.blocks as Array<Record<string, unknown>>).filter((block) => {
        const tagField = typeof block.tag === 'string' ? (block.tag as string).trim() : '';
        const hasTag = tagField.length > 0;
        return hasTags ? hasTag : !hasTag;
    });
    normalizedObj.matchedBlockCount = (normalizedObj.blocks as unknown[]).length;
}

function filterFulltextWindow(result: Awaited<ReturnType<typeof searchApi.fullTextSearchBlock>>, parsed: SearchFulltextArgs,
    permMgr: Parameters<ToolActionHandler>[0]['permMgr']): Record<string, unknown> {
    const filtered = filterFullTextSearchResultByPermission(result, permMgr);
    const window: Record<string, unknown> = { ...filtered, blocks: filtered.blocks ?? [] };
    if (parsed.parentId) applyFulltextParentIdFilter(window, parsed.parentId);
    if (parsed.hasTags !== undefined) applyFulltextHasTagsFilter(window, parsed.hasTags);
    return window;
}

async function collapseFulltextDuplicates(client: Parameters<ToolActionHandler>[0]['client'],
    permMgr: Parameters<ToolActionHandler>[0]['permMgr'], blocks: unknown[]) {
    const rows = blocks.filter((block): block is Record<string, unknown> => !!block && typeof block === 'object');
    const ids = possibleDuplicateIds(rows);
    if (!ids.length) return { data: blocks, duplicatesCollapsed: 0 };
    try {
        await permMgr.reload();
        const contentRows = await searchApi.querySQL(client,
            `/* verify_search_duplicates */ SELECT b.id, b.box, b.content FROM blocks b WHERE b.id IN (${sqlStringList(ids)})
            AND NOT EXISTS (SELECT 1 FROM attributes a WHERE a.block_id=b.id AND a.name='custom-verification-status') LIMIT ${ids.length}`);
        const verifiedContent = new Map(contentRows.flatMap(row => {
            if (!row || typeof row !== 'object') return [];
            const { id, box, content } = row as Record<string, unknown>;
            return typeof id === 'string' && typeof box === 'string' && permMgr.canRead(box) && typeof content === 'string'
                ? [[id, content] as const] : [];
        }));
        return textDuplicates(rows.filter(row => permMgr.canRead(readStringField(row, 'box', 'notebook'))), verifiedContent);
    } catch {
        return { data: blocks, duplicatesCollapsed: 0, duplicateCheck: 'unavailable' };
    }
}

function resolveSearchMethodMeta(parsed: SearchMethodArgs): { method?: number; methodName?: string } {
    const method = resolveSearchMethod(parsed.methodName, parsed.method);
    return {
        ...(method !== undefined ? { method } : {}),
        ...(method !== undefined ? { methodName: getSearchMethodName(method) } : {}),
    };
}

function createFulltextPaginatedResult(
    normalizedObj: Record<string, unknown>,
    parsed: SearchFulltextArgs,
    kernelMeta: { matchedBlockCount?: number; matchedRootCount?: number; pageCount?: number },
    resolvedArgs?: Record<string, unknown>,
    fallback?: Awaited<ReturnType<typeof keywordSearchWithFallback>>['fallback'],
): ToolResult {
    const blocks = Array.isArray(normalizedObj.blocks)
        ? normalizedObj.blocks as unknown[]
        : [];
    const page = parsed.page ?? 1;
    const pageSize = parsed.pageSize ?? 32;
    const truncated = applyTruncation(blocks, 20, `Use page/pageSize parameters to paginate. Current page: ${page}.`);
    const returnedTotal = blocks.length;
    const kernelPageCount = typeof kernelMeta.pageCount === 'number' ? kernelMeta.pageCount : 1;
    const permissionFilteredCount = typeof normalizedObj.filteredOutBlockCount === 'number'
        ? normalizedObj.filteredOutBlockCount as number
        : 0;
    const postFiltered = permissionFilteredCount > 0 || !!parsed.parentId || parsed.hasTags !== undefined;
    const total = postFiltered
        ? returnedTotal
        : (typeof kernelMeta.matchedBlockCount === 'number' ? kernelMeta.matchedBlockCount : returnedTotal);
    const fallbackApplied = fallback?.status === 'applied';
    const pagination = {
        total,
        page,
        pageSize,
        pageCount: postFiltered || fallbackApplied ? 1 : kernelPageCount,
        hasNextPage: !postFiltered && !fallbackApplied && page < kernelPageCount,
    };
    const { blocks: _ignoredBlocks, pageCount: _ignoredPageCount, ...restRaw } = normalizedObj;
    void _ignoredBlocks;
    void _ignoredPageCount;

    return createPaginatedResult(truncated.items, pagination, {
        ...restRaw,
        ...createPartialMetadata(permissionFilteredCount),
        ...buildTruncationSummary(returnedTotal, truncated.meta),
        ...searchCoverage(parsed.query, truncated.items, (resolveSearchMethodMeta(parsed).method ?? 0) === 0),
        ...(fallback ? { keywordFallback: fallback } : {}),
        returnedTotal,
        returnedPageCount: 1,
        returnedHasNextPage: false,
        ...(kernelMeta.matchedBlockCount !== undefined ? { kernelMatchedBlockCount: kernelMeta.matchedBlockCount } : {}),
        ...(kernelMeta.matchedRootCount !== undefined ? { kernelMatchedRootCount: kernelMeta.matchedRootCount } : {}),
        kernelPageCount,
        kernelHasNextPage: page < kernelPageCount,
        ...(fallbackApplied ? {
            paginationMode: 'keyword_or_first_window',
            pagingHint: '词元回退只返回首窗。继续翻页请用 keywordFallback.query 和 methodName=query_syntax 重查。',
        } : postFiltered ? {
            paginationMode: 'post_filtered_window',
            pagingHint: 'kernel* pagination fields describe the raw SiYuan search page before permission and parent/tag post-filtering.',
        } : {}),
        ...(parsed.parentId && returnedTotal === 0 ? {
            warning: 'No matching blocks were found in the requested document subtree. If the content was just created or updated, SiYuan full-text indexing may still be catching up; retry shortly.',
        } : {}),
        ...(resolvedArgs ? { resolvedArgs } : {}),
    });
}

function createSqlQueryResult(
    rows: unknown[],
    permission: {
        removedCount: number;
        permissionDeniedCount: number;
        unresolvedContextFilteredCount: number;
        unattributedRowsIncluded: number;
    },
    maxRows: number,
    resolvedArgs?: Record<string, unknown>,
    kernelMeta?: { kernelLimit?: number; kernelTruncated: boolean },
    searchHint?: ReturnType<typeof sqlSearchHint>,
): ToolResult {
    const locallyTruncated = applyTruncation(rows, maxRows, 'Add LIMIT and OFFSET to your SQL for pagination, or increase maxRows up to 1000.');
    const total = rows.length;
    const kernelTruncated = kernelMeta?.kernelTruncated === true;
    const truncated = kernelTruncated || locallyTruncated.meta?.truncated === true;
    const hint = kernelTruncated
        ? `SiYuan truncated the REST SQL response${kernelMeta?.kernelLimit ? ` at its default limit of ${kernelMeta.kernelLimit} rows` : ''}. Add explicit LIMIT and OFFSET clauses to paginate deterministically.`
        : locallyTruncated.meta?.hint;
    return createJsonResult({
        data: locallyTruncated.items,
        total,
        totalRows: total,
        showing: locallyTruncated.items.length,
        truncated,
        ...(hint ? { hint } : {}),
        ...(kernelMeta?.kernelLimit !== undefined ? { kernelLimit: kernelMeta.kernelLimit } : {}),
        kernelTruncated,
        ...createPartialMetadata(permission.removedCount),
        ...(permission.permissionDeniedCount > 0 ? { permissionDeniedCount: permission.permissionDeniedCount } : {}),
        ...(permission.unresolvedContextFilteredCount > 0 ? {
            unresolvedContextFilteredCount: permission.unresolvedContextFilteredCount,
            warning: 'Rows without notebook provenance were omitted because one or more notebooks are restricted. Include box/path/root_id in row-level queries, or run a scope-aware aggregate query.',
        } : {}),
        ...(permission.unattributedRowsIncluded > 0 ? {
            unattributedRowsIncluded: permission.unattributedRowsIncluded,
            permissionScope: 'all_notebooks_readable',
        } : {}),
        ...(resolvedArgs ? { resolvedArgs } : {}),
        ...(searchHint ? {
            recommendedPlaybook: workflowRecommendation('kb-health-audit'),
            nextCall: { tool: 'search', action: searchHint === 'atoms' ? 'list_atoms' : 'list_invalid_refs' },
        } : {}),
    });
}

export const SEARCH_ACTION_HANDLERS: Record<SearchAction, ToolActionHandler> = {
    fulltext: async ({ client, permMgr, rawArgs }) => {
        const parsed = SearchFulltextSchema.parse(rawArgs);
        if (parsed.parentId) {
            const { denied } = await ensurePermissionForDocumentId(client, permMgr, parsed.parentId, 'read');
            if (denied) return denied;
        }

        const resolvedMethod = resolveSearchMethodMeta(parsed);
        const resolvedOrderBy = resolveSortAlias(parsed.sortBy, parsed.orderBy);
        const { result, fallback } = await keywordSearchWithFallback(client, {
            query: parsed.query,
            method: resolvedMethod.method,
            types: resolveFulltextTypes(parsed),
            paths: parsed.paths,
            groupBy: parsed.groupBy,
            orderBy: resolvedOrderBy,
            page: parsed.page,
            pageSize: resolveFulltextRequestPageSize(parsed),
        }, candidate => (filterFulltextWindow(candidate, parsed, permMgr).blocks as unknown[]).length > 0, parsed.keywordFallback !== false);
        const normalizedObj = filterFulltextWindow(result, parsed, permMgr);
        const blocks = normalizeReferencedBlocks(normalizedObj.blocks as unknown[]);
        const { data, ...duplicates } = parsed.dedupe === false
            ? { data: blocks, duplicatesCollapsed: 0 } : await collapseFulltextDuplicates(client, permMgr, blocks);
        Object.assign(normalizedObj, duplicates, { blocks: await enrichItemsWithNotebookNames(client, data) });

        const shouldExposeResolvedArgs = parsed.methodName !== undefined || parsed.sortBy !== undefined;
        const resolvedArgs = shouldExposeResolvedArgs
            ? buildResolvedArgs({
                query: parsed.query,
                ...resolvedMethod,
                ...(resolvedOrderBy !== undefined ? { orderBy: resolvedOrderBy } : {}),
                ...(resolvedOrderBy !== undefined ? { sortBy: getFulltextSortName(resolvedOrderBy) } : {}),
            }).resolvedArgs
            : undefined;

        return createFulltextPaginatedResult(normalizedObj, parsed, {
            matchedBlockCount: typeof result.matchedBlockCount === 'number' ? result.matchedBlockCount : undefined,
            matchedRootCount: typeof result.matchedRootCount === 'number' ? result.matchedRootCount : undefined,
            pageCount: typeof (result as unknown as Record<string, unknown>).pageCount === 'number'
                ? (result as unknown as Record<string, unknown>).pageCount as number
                : undefined,
        }, resolvedArgs, fallback);
    },
    semantic: async ({ client, permMgr, rawArgs }) => {
        const parsed = SearchSemanticSchema.parse(rawArgs) as SearchSemanticArgs;
        const resolvedTypes = resolveFulltextTypes(parsed as unknown as SearchFulltextArgs);
        const result = await searchApi.semanticSearchBlock(client, {
            query: parsed.query,
            paths: parsed.paths,
            types: resolvedTypes,
            subTypes: parsed.subTypes,
            page: parsed.page,
            pageSize: parsed.pageSize,
        });
        const filtered = filterFullTextSearchResultByPermission(result, permMgr) as unknown as Record<string, unknown>;
        const blocks = normalizeReferencedBlocks(Array.isArray(filtered.blocks) ? filtered.blocks : []);
        const page = parsed.page ?? 1;
        const pageSize = parsed.pageSize ?? 32;
        const pageCount = typeof filtered.pageCount === 'number' ? filtered.pageCount : 1;
        const permissionFilteredCount = typeof filtered.filteredOutBlockCount === 'number'
            ? filtered.filteredOutBlockCount
            : 0;
        const { blocks: _blocks, ...metadata } = filtered;
        void _blocks;
        return createPaginatedResult(blocks, {
            total: blocks.length,
            page,
            pageSize,
            pageCount,
            hasNextPage: page < pageCount,
        }, {
            ...metadata,
            ...createPartialMetadata(permissionFilteredCount),
            ...searchCoverage(parsed.query, blocks),
            kernelMatchedBlockCount: typeof result.matchedBlockCount === 'number' ? result.matchedBlockCount : blocks.length,
            kernelMatchedRootCount: typeof result.matchedRootCount === 'number' ? result.matchedRootCount : undefined,
            dataEgress: true,
            externalCost: true,
            hint: blocks.length === 0
                ? 'No semantic candidates were returned. Verify that the SiYuan 3.8 embedding model is enabled and the index has been built.'
                : 'Semantic hits are candidates rather than evidence. Read the stable block ID and verify its source attributes before reuse.',
        });
    },
    knowledge: async ({ client, permMgr, rawArgs }) => {
        const parsed = SearchKnowledgeSchema.parse(rawArgs);
        if (parsed.intent) return researchKnowledge(client, permMgr, parsed);
        return knowledgeSearch(client, permMgr, { ...parsed, query: parsed.query! });
    },
    impact: async ({ client, permMgr, rawArgs }) => researchImpact(client, permMgr, SearchImpactSchema.parse(rawArgs)),
    check_anchor: async ({ client, permMgr, rawArgs }) => {
        const parsed = SearchCheckAnchorSchema.parse(rawArgs);
        return checkAnchors(client, permMgr, parsed);
    },
    list_atoms: async ({ client, permMgr, rawArgs }) => listAtoms(client, permMgr, SearchListAtomsSchema.parse(rawArgs)),
    lint: async ({ client, permMgr, rawArgs }) => lintKnowledgeScope(client, permMgr, SearchLintSchema.parse(rawArgs)),
    sql_schema: async ({ client, rawArgs }) => {
        SearchSqlSchemaSchema.parse(rawArgs);
        const result = await callOfficialMcpTool(client, 'sql', { action: 'schema' });
        if (result.isError) return result;
        return createJsonResult({
            schema: result.content.filter(item => item.type === 'text').map(item => item.text).join('\n'),
        });
    },
    query_sql: async ({ client, permMgr, rawArgs }) => {
        const parsed = SearchQuerySqlSchema.parse(rawArgs);
        const stmt = resolveAliasString(parsed.stmt, parsed.sql);
        try {
            assertReadOnlySql(stmt ?? '');
        } catch (error) {
            return createErrorResult(
                error,
                { tool: SEARCH_TOOL_NAME, action: 'query_sql', rawArgs },
            );
        }
        await permMgr.reload();
        if (hasRestrictedNotebookPermissions(permMgr)) {
            return createErrorResult(
                new Error('Raw SQL queries are unavailable while any notebook has permission "none" because arbitrary SELECT expressions can hide or forge row provenance. Grant read access to every notebook, or use a scope-aware search/database action.'),
                { tool: SEARCH_TOOL_NAME, action: 'query_sql', rawArgs },
            );
        }
        const result = await searchApi.querySQLWithMeta(client, stmt ?? '');
        const rows = result.rows;
        const filtered = await filterItemsByPermission(client, rows, permMgr);
        const resolvedArgs = parsed.sql !== undefined
            ? buildResolvedArgs({ stmt }).resolvedArgs
            : undefined;
        return createSqlQueryResult(filtered.items, filtered, parsed.maxRows ?? 200, resolvedArgs, result, sqlSearchHint(stmt ?? ''));
    },
    get_backlinks: async ({ client, permMgr, rawArgs }) => {
        const parsed = SearchGetBacklinksSchema.parse(rawArgs);
        const scopeRootId = resolveAliasString(parsed.refTreeID, parsed.scopeRootId);
        const mode = parsed.mode ?? (parsed.databaseFilter ? 'links' : 'both');
        const { denied } = await ensurePermissionForDocumentId(client, permMgr, parsed.id, 'read');
        if (denied) return denied;
        if (parsed.databaseFilter) {
            const { ensurePermissionForAvId } = await import('../av/handlers');
            const permission = await ensurePermissionForAvId(client, permMgr, parsed.databaseFilter.avID, 'read');
            if (permission.denied) return permission.denied;
        }
        try {
            const result = await getBacklinksWithDiagnostics(client, parsed.id, {
                keyword: parsed.keyword,
                refTreeID: scopeRootId,
                mode,
                databaseFilter: parsed.databaseFilter,
            });
            const filtered = filterBacklinkResultByPermission(result, permMgr);
            return createJsonResult({
                ...filtered,
                mode,
                backlinks: mode !== 'mentions' ? normalizeReferencedBlocks(Array.isArray(filtered.backlinks) ? filtered.backlinks : []) : [],
                backmentions: mode !== 'links' ? normalizeReferencedBlocks(Array.isArray(filtered.backmentions) ? filtered.backmentions : []) : [],
                ...(result.sourcePayloadMissing ? { sourcePayloadMissing: true } : {}),
                ...(result.fallbackQuery ? { fallbackQuery: result.fallbackQuery } : {}),
                ...(result.resultConfidence ? { resultConfidence: result.resultConfidence } : {}),
                ...(result.backlinkDiagnostics ? { backlinkDiagnostics: result.backlinkDiagnostics } : {}),
                ...(parsed.scopeRootId !== undefined ? { resolvedArgs: { refTreeID: scopeRootId } } : {}),
                ...(result.fallbackUsed ? { warning: 'SiYuan returned no backlink/backmention payload; SQL fallback results are shown.' } : {}),
            });
        } catch (error) {
            if (isPermissionRelatedApiError(error)) {
                return createJsonResult({
                    backlinks: [],
                    backmentions: [],
                    warning: 'SiYuan rejected part of the backlink/backmention query due to restricted notebooks; restricted results were omitted.',
                    partial: true,
                    reason: 'permission_filtered',
                    permissionSummary: createPartialMetadata(1).permissionSummary,
                });
            }
            throw error;
        }
    },
    search_refs: async ({ client, permMgr, rawArgs }) => {
        const parsed = SearchRefsSchema.parse(rawArgs);
        const { denied } = await ensurePermissionForDocumentId(client, permMgr, parsed.id, 'read');
        if (denied) return denied;
        const result = await searchApi.searchRefBlock(client, parsed);
        const typed = result && typeof result === 'object' ? result as Record<string, unknown> : {};
        const blocks = Array.isArray(typed.blocks) ? typed.blocks : [];
        const filtered = await filterItemsByPermission(client, blocks, permMgr);
        const normalizedBlocks = normalizeReferencedBlocks(filtered.items);
        return createJsonResult({
            ...typed,
            blocks: normalizedBlocks,
            data: normalizedBlocks,
            total: normalizedBlocks.length,
            showing: normalizedBlocks.length,
            truncated: false,
            ...createPartialMetadata(filtered.removedCount),
        });
    },
    find_replace: async ({ client, permMgr, rawArgs }) => {
        const parsed = SearchFindReplaceSchema.parse(rawArgs);
        for (const id of parsed.ids) {
            const { denied } = await ensurePermissionForDocumentId(client, permMgr, id, 'write');
            if (denied) return denied;
        }
        if (Array.isArray(parsed.paths)) {
            for (const path of parsed.paths) {
                const notebook = await resolveNotebookForPath(client, path);
                if (!notebook) continue;
                const denied = await ensurePermissionForNotebook(permMgr, notebook, 'write');
                if (denied) return denied;
            }
        }
        const resolvedMethod = resolveSearchMethodMeta(parsed);
        const resolvedOrderBy = resolveSortAlias(parsed.sortBy, parsed.orderBy);
        await searchApi.findReplace(client, {
            k: parsed.k,
            r: parsed.r,
            ids: parsed.ids,
            ...(parsed.paths ? { paths: parsed.paths } : {}),
            ...(parsed.types ? { types: parsed.types } : {}),
            ...(resolvedMethod.method !== undefined ? { method: resolvedMethod.method } : {}),
            ...(resolvedOrderBy !== undefined ? { orderBy: resolvedOrderBy } : {}),
            ...(parsed.groupBy !== undefined ? { groupBy: parsed.groupBy } : {}),
            ...(parsed.replaceTypes ? { replaceTypes: parsed.replaceTypes } : {}),
        });
        const shouldExposeResolvedArgs = parsed.methodName !== undefined || parsed.sortBy !== undefined;
        return createJsonResult({
            success: true,
            replaced: true,
            ids: parsed.ids,
            k: parsed.k,
            r: parsed.r,
            ...(parsed.paths ? { paths: parsed.paths } : {}),
            ...(shouldExposeResolvedArgs ? {
                resolvedArgs: buildResolvedArgs({
                    ...resolvedMethod,
                    ...(resolvedOrderBy !== undefined ? { orderBy: resolvedOrderBy } : {}),
                    ...(resolvedOrderBy !== undefined ? { sortBy: getFulltextSortName(resolvedOrderBy) } : {}),
                }).resolvedArgs,
            } : {}),
        });
    },
    list_invalid_refs: async ({ client, permMgr, rawArgs }) => {
        const parsed = SearchListInvalidRefsSchema.parse(rawArgs);
        const result = await searchApi.listInvalidBlockRefs(client, parsed.page, parsed.pageSize);
        const filtered = filterFullTextSearchResultByPermission((result ?? {}) as {
            blocks?: unknown[];
            matchedBlockCount?: number;
            matchedRootCount?: number;
        }, permMgr);
        const filteredObj = filtered as unknown as Record<string, unknown>;
        const blocks = Array.isArray(filteredObj.blocks) ? filteredObj.blocks : [];
        const normalizedBlocks = normalizeReferencedBlocks(blocks);
        return createJsonResult({
            ...filteredObj,
            blocks: normalizedBlocks,
            data: normalizedBlocks,
            total: normalizedBlocks.length,
            showing: normalizedBlocks.length,
            truncated: false,
            ...createPartialMetadata(typeof filteredObj.filteredOutBlockCount === 'number' ? filteredObj.filteredOutBlockCount as number : 0),
        });
    },
    criteria_list: async ({ client, rawArgs }) => {
        SearchCriteriaListSchema.parse(rawArgs);
        const criteria = await searchApi.getCriteria(client);
        return createJsonResult({
            criteria,
            data: criteria,
            total: criteria.length,
            showing: criteria.length,
            truncated: false,
        });
    },
    criteria_save: async ({ client, rawArgs }) => {
        const parsed = SearchCriteriaSaveSchema.parse(rawArgs);
        await searchApi.setCriterion(client, { name: parsed.name, obj: parsed.obj });
        return createJsonResult({
            success: true,
            saved: true,
            name: parsed.name,
        });
    },
    criteria_remove: async ({ client, rawArgs }) => {
        const parsed = SearchCriteriaRemoveSchema.parse(rawArgs);
        await searchApi.removeCriterion(client, parsed.name);
        return createJsonResult({
            success: true,
            removed: true,
            name: parsed.name,
        });
    },
};
