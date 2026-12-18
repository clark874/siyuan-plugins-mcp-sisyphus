import type { SiYuanClient } from '../api/client';
import { querySQLWithMeta } from '../api/search';
import { atomProjectCondition, excludedNotebookCondition } from '../tools/search/atom-metadata';
import { escapeSqlString } from '../tools/internal/context';
import type { PermissionManager } from './permissions';

export const PRIOR_ART_DESCRIPTOR_ATTRIBUTES = [
    'custom-prior-art-anchors', 'custom-claim-scope', 'custom-source-archive-state',
    'custom-erratum-id', 'custom-erratum-acked',
    'custom-theorem-key', 'custom-primary-paper', 'custom-reusing-papers', 'custom-collision-boundary',
] as const;

const ANCHOR = /^[a-z]+\d{4}:[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const BLOCK_ID = /^\d{14}-[a-z0-9]{7}$/u;
const CLAIM_SCOPES = ['primary_novelty', 'background_lemma', 'prior_art_extension'];
const ARCHIVE_STATES = ['local-fulltext-archived', 'local-excerpt-only', 'external-reported', 'pending-local-archive'];
const ROW_LIMIT = 250;
const PROJECT_LIMIT = 12;
const quote = (value: string) => `'${escapeSqlString(value)}'`;

export function readPriorArtAnchors(value?: string): string[] {
    return value?.split(';').filter(anchor => anchor.length <= 120 && ANCHOR.test(anchor)) ?? [];
}

export function readErratumAcknowledgments(value?: string): string[] | undefined {
    if (!value) return [];
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { return undefined; }
    if (!Array.isArray(parsed) || parsed.length > 50 || !parsed.every(id => typeof id === 'string' && BLOCK_ID.test(id))) return undefined;
    return parsed;
}

export function isPriorArtArchivePending(value?: string): boolean {
    return value === 'external-reported' || value === 'pending-local-archive';
}

export const PAPER_KEY = /^[\p{L}\p{N}][\p{L}\p{N}_.:-]{0,119}$/u;
export const PAPER_BOUNDARIES = ['exclusive', 'shared-foundation', 'disclosure-required'];

export function validatePriorArtDescriptor(attrs: Record<string, string>): void {
    const primary = attrs['custom-primary-paper'];
    const theorem = attrs['custom-theorem-key'];
    const reuse = attrs['custom-reusing-papers'] ? attrs['custom-reusing-papers'].split(';') : [];
    if ([primary, theorem].some(key => key && !PAPER_KEY.test(key)) || reuse.some(key => !PAPER_KEY.test(key))
        || new Set(reuse).size !== reuse.length || reuse.includes(primary)) {
        throw new Error('论文键和定理键以字母或数字开头，允许点、下划线、冒号和短横线，限 120 字。复用论文键用分号分隔，不得重复或包含主报论文。');
    }
    const boundary = attrs['custom-collision-boundary'];
    if (boundary && !PAPER_BOUNDARIES.includes(boundary)) {
        throw new Error('论文归属边界须为 exclusive、shared-foundation 或 disclosure-required。');
    }
    const value = attrs['custom-prior-art-anchors'];
    const anchors = readPriorArtAnchors(value);
    if (value && (anchors.join(';') !== value || anchors.length > 20 || new Set(anchors).size !== anchors.length)) {
        throw new Error('先例锚点使用小写“姓氏年份:短词-短词”格式，多个锚点以分号连接，最多 20 个且不得重复。');
    }
    const claimScope = attrs['custom-claim-scope'];
    if (claimScope && (!CLAIM_SCOPES.includes(claimScope) || !anchors.length)) {
        throw new Error('主张分级须使用已登记的先例锚点及 primary_novelty、background_lemma 或 prior_art_extension。');
    }
    const archiveState = attrs['custom-source-archive-state'];
    if (archiveState && !ARCHIVE_STATES.includes(archiveState)) {
        throw new Error('归档状态须为 local-fulltext-archived、local-excerpt-only、external-reported 或 pending-local-archive。');
    }
    if (isPriorArtArchivePending(archiveState) && attrs['custom-verification-status'] === 'evidence-verified'
        && attrs['custom-verification-axes']?.split(';').some(axis => axis.trim() === 'prior_art')) {
        throw new Error('外部转述或待归档资料不能完成先例终审，请先归档可回读的来源。');
    }
    if (attrs['custom-erratum-id'] && !BLOCK_ID.test(attrs['custom-erratum-id'])) {
        throw new Error('custom-erratum-id 须填写一条可读勘误的块 ID。');
    }
    if (readErratumAcknowledgments(attrs['custom-erratum-acked']) === undefined) {
        throw new Error('custom-erratum-acked 须是已处理勘误块 ID 的 JSON 数组，最多 50 条。');
    }
}

type PriorArtRow = { id: string; box: string; anchors: string; workstream?: string };
const anchorPrefix = (anchor: string) => anchor.split(':')[0];

async function loadPriorArtRows(client: SiYuanClient, permissions: PermissionManager, projectId: string,
    anchors: readonly string[], primaryOnly: boolean) {
    const candidates = [...new Set(anchors.filter(anchor => ANCHOR.test(anchor)))].slice(0, 50);
    if (!candidates.length) return { rows: [] as PriorArtRow[], complete: true };
    const keys = primaryOnly ? candidates.map(anchor => `;${anchor};`)
        : [...new Set(candidates.map(anchor => `;${anchorPrefix(anchor)}:`))];
    const { rows, kernelTruncated } = await querySQLWithMeta(client, `
        /* prior_art_anchor_rows */ SELECT DISTINCT b.id,b.box,anchors.value AS anchors,stream.value AS workstream
        FROM attributes anchors JOIN blocks b ON b.id=anchors.block_id
        LEFT JOIN attributes stream ON stream.block_id=b.id AND stream.name='custom-knowledge-workstream'
        WHERE anchors.name='custom-prior-art-anchors' AND ${atomProjectCondition(projectId, 'b.id')}
        ${excludedNotebookCondition(permissions, 'b.box')}
        AND (${keys.map(key => `instr(';' || anchors.value || ';', ${quote(key)}) > 0`).join(' OR ')})
        ${primaryOnly ? `AND trim(COALESCE(stream.value,''))<>''
            AND NOT EXISTS (SELECT 1 FROM attributes duplicate WHERE duplicate.block_id=b.id
                AND duplicate.name=stream.name AND duplicate.value<>stream.value)
            AND EXISTS (SELECT 1 FROM attributes scope WHERE scope.block_id=b.id
                AND scope.name='custom-claim-scope' AND scope.value='primary_novelty')
            AND NOT EXISTS (SELECT 1 FROM attributes verified WHERE verified.block_id=b.id
                AND verified.name='custom-verification-status' AND verified.value='deprecated')` : ''}
        ORDER BY b.id LIMIT ${ROW_LIMIT + 1}
    `);
    return {
        rows: (rows as PriorArtRow[]).slice(0, ROW_LIMIT).filter(row => row.box && permissions.canRead(row.box)),
        complete: candidates.length === new Set(anchors).size && !kernelTruncated && rows.length <= ROW_LIMIT,
    };
}

export async function findPriorArtAnchorVariants(client: SiYuanClient, permissions: PermissionManager,
    projectId: string, anchors: readonly string[]) {
    const { rows } = await loadPriorArtRows(client, permissions, projectId, anchors, false);
    const requested = new Set(anchors);
    const prefixes = new Set(anchors.map(anchorPrefix));
    const groups = new Map<string, Set<string>>();
    for (const anchor of rows.flatMap(row => readPriorArtAnchors(row.anchors))) {
        const prefix = anchorPrefix(anchor);
        if (requested.has(anchor) || !prefixes.has(prefix)) continue;
        const group = groups.get(prefix) ?? new Set<string>();
        group.add(anchor);
        groups.set(prefix, group);
    }
    return [...groups].map(([prefix, values]) => ({ prefix, existingAnchors: [...values].sort().slice(0, 20) }));
}

export async function findPriorArtDuplicateClaims(client: SiYuanClient, permissions: PermissionManager,
    seeds: Array<{ id: string; projectId: string; anchors: string[] }>) {
    const projects = new Map<string, typeof seeds>();
    for (const row of seeds) {
        if (row.projectId && row.anchors.length) projects.set(row.projectId, [...projects.get(row.projectId) ?? [], row]);
    }
    let complete = projects.size <= PROJECT_LIMIT;
    const findings: Array<{ rule: 'cross_workstream_duplicate_claim'; ids: string[]; value: string; projectId: string }> = [];
    for (const [projectId, included] of [...projects].slice(0, PROJECT_LIMIT)) {
        const requested = new Set(included.flatMap(row => row.anchors));
        const seedIds = new Set(included.map(row => row.id));
        const peers = await loadPriorArtRows(client, permissions, projectId, [...requested], true);
        complete &&= peers.complete;
        const byAnchor = new Map<string, PriorArtRow[]>();
        for (const peer of peers.rows) {
            if (!peer.workstream?.trim()) continue;
            for (const anchor of readPriorArtAnchors(peer.anchors)) {
                if (requested.has(anchor)) byAnchor.set(anchor, [...byAnchor.get(anchor) ?? [], peer]);
            }
        }
        for (const [anchor, rows] of byAnchor) {
            const ids = [...new Set(rows.map(row => row.id))];
            if (ids.length > 1 && ids.some(id => seedIds.has(id)) && new Set(rows.map(row => row.workstream)).size > 1) {
                findings.push({ rule: 'cross_workstream_duplicate_claim', ids, value: anchor, projectId });
            }
        }
    }
    return { complete, findings };
}
