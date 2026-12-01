import type { SiYuanClient } from '../../api/client';
import * as searchApi from '../../api/search';
import { requireKernel389 } from '../../api/system';
import { escapeSqlString } from '../internal/context';

function escapeSqlLike(value: string): string {
    return value
        .replace(/\0/g, '')
        .replace(/\\/g, '\\\\')
        .replace(/%/g, '\\%')
        .replace(/_/g, '\\_')
        .replace(/'/g, "''");
}

function hasBacklinkPayload(result: unknown): result is { backlinks?: unknown[]; backmentions?: unknown[] } {
    return !!result && typeof result === 'object';
}

const READ_ONLY_SQL_ERROR = 'Only SELECT statements and WITH CTEs whose main statement is SELECT are allowed. Mutation queries (INSERT, UPDATE, DELETE, DROP, ALTER, CREATE) are forbidden.';

function maskSqlLiteralsAndComments(stmt: string): string {
    let result = '';
    let index = 0;

    while (index < stmt.length) {
        const current = stmt[index];
        const next = stmt[index + 1];

        if (current === '-' && next === '-') {
            result += '  ';
            index += 2;
            while (index < stmt.length && stmt[index] !== '\n') {
                result += ' ';
                index += 1;
            }
            continue;
        }

        if (current === '/' && next === '*') {
            result += '  ';
            index += 2;
            while (index < stmt.length) {
                if (stmt[index] === '*' && stmt[index + 1] === '/') {
                    result += '  ';
                    index += 2;
                    break;
                }
                result += stmt[index] === '\n' ? '\n' : ' ';
                index += 1;
            }
            continue;
        }

        if (current === '\'' || current === '"' || current === '`') {
            const quote = current;
            result += ' ';
            index += 1;
            while (index < stmt.length) {
                const char = stmt[index];
                result += char === '\n' ? '\n' : ' ';
                index += 1;
                if (char === quote) {
                    if ((quote === '\'' || quote === '"') && stmt[index] === quote) {
                        result += ' ';
                        index += 1;
                        continue;
                    }
                    break;
                }
            }
            continue;
        }

        if (current === '[') {
            result += ' ';
            index += 1;
            while (index < stmt.length) {
                const char = stmt[index];
                result += char === '\n' ? '\n' : ' ';
                index += 1;
                if (char === ']') break;
            }
            continue;
        }

        result += current;
        index += 1;
    }

    return result;
}

/** 只在实际表名和原子类型筛选出现时提供用途相同的操作建议。 */
export function sqlSearchHint(stmt: string): 'atoms' | 'refs' | undefined {
    const masked = maskSqlLiteralsAndComments(stmt);
    if (/\b(?:from|join)\s+attributes\b/i.test(masked)) {
        for (const match of masked.matchAll(/\bname\s*=/gi)) {
            if (/^\s*'custom-atom-type'/i.test(stmt.slice(match.index! + match[0].length))) return 'atoms';
        }
    }
    if (!/\b(?:from|join)\s+refs\b/i.test(masked)) return undefined;
    return /\bdef_block_id\b/i.test(masked) &&
        (/\bnot\s+exists\b/i.test(masked) || (/\bleft\s+join\s+blocks\b/i.test(masked) && /\b(?:id|def_block_id)\s+is\s+null\b/i.test(masked)))
        ? 'refs' : undefined;
}

function skipWhitespace(value: string, index: number): number {
    while (index < value.length && /\s/.test(value[index])) index += 1;
    return index;
}

function readKeyword(value: string, index: number): { keyword: string; end: number } | null {
    const start = skipWhitespace(value, index);
    const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(value.slice(start));
    if (!match) return null;
    return { keyword: match[0].toUpperCase(), end: start + match[0].length };
}

function skipIdentifier(value: string, index: number): number {
    const start = skipWhitespace(value, index);
    const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(value.slice(start));
    if (!match) throw new Error(READ_ONLY_SQL_ERROR);
    return start + match[0].length;
}

function skipBalancedParens(value: string, index: number): number {
    const start = skipWhitespace(value, index);
    if (value[start] !== '(') throw new Error(READ_ONLY_SQL_ERROR);

    let depth = 0;
    for (let cursor = start; cursor < value.length; cursor += 1) {
        if (value[cursor] === '(') depth += 1;
        if (value[cursor] === ')') {
            depth -= 1;
            if (depth === 0) return cursor + 1;
        }
    }

    throw new Error(READ_ONLY_SQL_ERROR);
}

function assertNoAdditionalStatements(masked: string): void {
    const firstSemicolon = masked.indexOf(';');
    if (firstSemicolon < 0) return;
    if (masked.slice(firstSemicolon + 1).trim().length > 0) {
        throw new Error(READ_ONLY_SQL_ERROR);
    }
}

function assertReadOnlyWithSql(masked: string, withEnd: number): void {
    let index = skipWhitespace(masked, withEnd);
    const maybeRecursive = readKeyword(masked, index);
    if (maybeRecursive?.keyword === 'RECURSIVE') {
        index = maybeRecursive.end;
    }

    while (index < masked.length) {
        index = skipIdentifier(masked, index);
        index = skipWhitespace(masked, index);

        if (masked[index] === '(') {
            index = skipBalancedParens(masked, index);
            index = skipWhitespace(masked, index);
        }

        const asKeyword = readKeyword(masked, index);
        if (asKeyword?.keyword !== 'AS') throw new Error(READ_ONLY_SQL_ERROR);
        index = skipWhitespace(masked, asKeyword.end);

        const materializedKeyword = readKeyword(masked, index);
        if (materializedKeyword?.keyword === 'MATERIALIZED') {
            index = skipWhitespace(masked, materializedKeyword.end);
        } else if (materializedKeyword?.keyword === 'NOT') {
            const nextKeyword = readKeyword(masked, materializedKeyword.end);
            if (nextKeyword?.keyword !== 'MATERIALIZED') throw new Error(READ_ONLY_SQL_ERROR);
            index = skipWhitespace(masked, nextKeyword.end);
        }

        index = skipBalancedParens(masked, index);
        index = skipWhitespace(masked, index);

        if (masked[index] === ',') {
            index += 1;
            continue;
        }

        const mainStatement = readKeyword(masked, index);
        if (mainStatement?.keyword !== 'SELECT') {
            throw new Error(READ_ONLY_SQL_ERROR);
        }
        return;
    }

    throw new Error(READ_ONLY_SQL_ERROR);
}

export function assertReadOnlySql(stmt: string): void {
    const masked = maskSqlLiteralsAndComments(stmt).trim();
    assertNoAdditionalStatements(masked);

    const firstWord = readKeyword(masked, 0);
    if (firstWord?.keyword === 'SELECT') {
        return;
    }
    if (firstWord?.keyword === 'WITH') {
        assertReadOnlyWithSql(masked, firstWord.end);
        return;
    }

    throw new Error(READ_ONLY_SQL_ERROR);
}

/** 自定义列名属于 SQL 的输出契约；通配投影继续使用精简响应。 */
export function hasExplicitSqlProjection(stmt: string): boolean {
    let depth = 0;
    let outer = '';
    const masked = maskSqlLiteralsAndComments(stmt).replace(/\[[^\]]*\]/gu, name => ' '.repeat(name.length));
    for (const ch of masked) {
        if (ch === '(') {
            if (depth === 0) outer += '(';
            depth++;
        } else if (ch === ')') {
            if (--depth === 0) outer += ')';
        } else if (depth === 0) {
            outer += ch;
        }
    }
    const projections = [...outer.matchAll(/\bSELECT\s+([\s\S]*?)(?=\b(?:FROM|WHERE|UNION|INTERSECT|EXCEPT|GROUP|ORDER|LIMIT)\b|;|$)/giu)];
    return projections.length > 0 && projections.every(([, projection]) =>
        !/(?:^|,)\s*(?:(?:DISTINCT|ALL)\s+)?(?:[\w$]*\s*\.\s*)*\*\s*(?=,|$)/iu.test(projection));
}

async function getBlockLabel(client: SiYuanClient, id: string): Promise<string | undefined> {
    const rows = await searchApi.querySQL(
        client,
        `SELECT content, name FROM blocks WHERE id = '${escapeSqlString(id)}' LIMIT 1`,
    );
    const row = Array.isArray(rows) && rows[0] && typeof rows[0] === 'object'
        ? rows[0] as Record<string, unknown>
        : null;
    if (!row) return undefined;

    const label = [row.content, row.name].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
    return label?.trim();
}

async function queryFallbackBacklinkRows(
    client: SiYuanClient,
    id: string,
    keyword?: string,
    refTreeID?: string,
): Promise<unknown[]> {
    const escapedId = escapeSqlString(id);
    const filters = [
        "s.type = 'textmark block-ref'",
        `instr(s.markdown, '${escapedId}') > 0`,
    ];
    if (refTreeID) {
        filters.push(`s.root_id = '${escapeSqlString(refTreeID)}'`);
    }
    if (keyword && keyword.trim()) {
        filters.push(`b.content LIKE '%${escapeSqlLike(keyword.trim())}%' ESCAPE '\\'`);
    }

    return searchApi.querySQL(
        client,
        `
        SELECT
            s.block_id AS id,
            s.root_id,
            s.box,
            s.path,
            b.hpath,
            b.type,
            b.content,
            b.markdown
        FROM spans s
        LEFT JOIN blocks b ON b.id = s.block_id
        WHERE ${filters.join(' AND ')}
        ORDER BY b.updated DESC
        LIMIT 200
        `.trim(),
    );
}

async function queryFallbackBackmentionRows(
    client: SiYuanClient,
    id: string,
    keyword?: string,
    refTreeID?: string,
): Promise<unknown[]> {
    const label = await getBlockLabel(client, id);
    if (!label) return [];

    const filters = [
        `id != '${escapeSqlString(id)}'`,
        `instr(content, '${escapeSqlString(label)}') > 0`,
    ];
    if (refTreeID) {
        filters.push(`root_id = '${escapeSqlString(refTreeID)}'`);
    }
    if (keyword && keyword.trim()) {
        filters.push(`instr(content, '${escapeSqlString(keyword.trim())}') > 0`);
    }

    return searchApi.querySQL(
        client,
        `
        SELECT
            id,
            root_id,
            box,
            path,
            hpath,
            type,
            content,
            markdown
        FROM blocks
        WHERE ${filters.join(' AND ')}
        ORDER BY updated DESC
        LIMIT 200
        `.trim(),
    );
}

export async function getBacklinkDocWithFallback(
    client: SiYuanClient,
    id: string,
    keyword?: string,
    refTreeID?: string,
): Promise<{ backlinks: unknown[]; backmentions: unknown[]; fallbackUsed?: boolean; sourcePayloadMissing?: boolean; fallbackQuery?: 'sql'; resultConfidence?: 'fallback' }> {
    const result = await searchApi.getBacklinkDoc(client, id, keyword, refTreeID);
    if (hasBacklinkPayload(result) && (Array.isArray(result.backlinks) || Array.isArray(result.backmentions))) {
        return {
            backlinks: Array.isArray(result.backlinks) ? result.backlinks : [],
            backmentions: Array.isArray(result.backmentions) ? result.backmentions : [],
        };
    }

    const [backlinks, backmentions] = await Promise.all([
        queryFallbackBacklinkRows(client, id, keyword, refTreeID),
        queryFallbackBackmentionRows(client, id, keyword, refTreeID),
    ]);
    return {
        backlinks,
        backmentions,
        fallbackUsed: true,
        sourcePayloadMissing: true,
        fallbackQuery: 'sql',
        resultConfidence: 'fallback',
    };
}

export async function getBackmentionDocWithFallback(
    client: SiYuanClient,
    id: string,
    keyword?: string,
    refTreeID?: string,
): Promise<{ backmentions: unknown[]; fallbackUsed?: boolean; sourcePayloadMissing?: boolean; fallbackQuery?: 'sql'; resultConfidence?: 'fallback' }> {
    const result = await searchApi.getBackmentionDoc(client, id, keyword, refTreeID);
    if (result && typeof result === 'object' && Array.isArray((result as { backmentions?: unknown[] }).backmentions)) {
        return { backmentions: (result as { backmentions: unknown[] }).backmentions };
    }

    const backmentions = await queryFallbackBackmentionRows(client, id, keyword, refTreeID);
    return {
        backmentions,
        fallbackUsed: true,
        sourcePayloadMissing: true,
        fallbackQuery: 'sql',
        resultConfidence: 'fallback',
    };
}

export interface BacklinkDiagnostics {
    refreshed: boolean;
    nativeRecoveredAfterRefresh: boolean;
    refsTableBacklinkCount?: number;
    refsTableBackmentionCount?: number;
}

function hasMentionPayload(result: unknown): result is { backmentions: unknown[] } {
    return !!result && typeof result === 'object' && Array.isArray((result as { backmentions?: unknown[] }).backmentions);
}

async function countBacklinkRefs(client: SiYuanClient, id: string): Promise<{ backlink: number; mention: number }> {
    const rows = (await searchApi.querySQL(
        client,
        `SELECT (SELECT COUNT(*) FROM refs WHERE def_block_id='${escapeSqlString(id)}') AS backlink_count, (SELECT COUNT(*) FROM refs WHERE block_id='${escapeSqlString(id)}') AS mention_count`,
    )) as Array<Record<string, unknown>>;
    const row = Array.isArray(rows) && rows[0] ? rows[0] : {};
    return {
        backlink: typeof row.backlink_count === 'number' ? row.backlink_count : 0,
        mention: typeof row.mention_count === 'number' ? row.mention_count : 0,
    };
}

/**
 * get_backlinks 的统一取数路径：无来源范围时查询全局 SQL 索引；有范围时优先使用原生端点，
 * 载荷缺失则刷新一次并重试，仍缺失才用 SQL 兜底并附上诊断。
 */
export async function getBacklinksWithDiagnostics(
    client: SiYuanClient,
    id: string,
    options: { keyword?: string; refTreeID?: string; mode: 'links' | 'mentions' | 'both'; databaseFilter?: { avID: string; filters: unknown[] } },
): Promise<{
    backlinks: unknown[];
    backmentions: unknown[];
    fallbackUsed?: boolean;
    sourcePayloadMissing?: boolean;
    fallbackQuery?: 'sql';
    resultConfidence?: 'fallback';
    backlinkDiagnostics?: BacklinkDiagnostics;
}> {
    if (options.databaseFilter) {
        await requireKernel389(client);
        if (options.mode !== 'links') throw new Error('数据库字段条件仅过滤反链，请使用 mode=links。');
        const result = await client.requestRead<{ backlinks: unknown[] }>('/api/ref/getBacklink2', {
            id, k: options.keyword ?? '', mk: '', containChildren: false, includeBacklinks: true, includeMentions: false,
            sourceFilter: { database: options.databaseFilter },
        });
        if (!result || !Array.isArray(result.backlinks)) throw new Error('原生字段筛选没有返回有效结果；不会降级为未筛选查询。');
        const links = options.refTreeID ? result.backlinks.filter((row: any) => (row.rootID ?? row.root_id ?? row.id) === options.refTreeID) : result.backlinks;
        return { backlinks: links, backmentions: [] };
    }
    const needLinks = options.mode !== 'mentions';
    const needMentions = options.mode !== 'links';

    if (!options.refTreeID?.trim()) {
        const [backlinks, backmentions] = await Promise.all([
            needLinks ? queryFallbackBacklinkRows(client, id, options.keyword) : Promise.resolve([] as unknown[]),
            needMentions ? queryFallbackBackmentionRows(client, id, options.keyword) : Promise.resolve([] as unknown[]),
        ]);
        return { backlinks, backmentions, fallbackQuery: 'sql', resultConfidence: 'fallback' };
    }

    const [nativeLinks, nativeMentions] = await Promise.all([
        needLinks ? searchApi.getBacklinkDoc(client, id, options.keyword, options.refTreeID) : Promise.resolve(null),
        needMentions ? searchApi.getBackmentionDoc(client, id, options.keyword, options.refTreeID) : Promise.resolve(null),
    ]);
    let links = hasBacklinkPayload(nativeLinks) && Array.isArray(nativeLinks.backlinks) ? nativeLinks.backlinks : undefined;
    let mentions = hasMentionPayload(nativeMentions) ? nativeMentions.backmentions : undefined;

    const diagnostics: BacklinkDiagnostics = { refreshed: false, nativeRecoveredAfterRefresh: false };
    const missingNative = (needLinks && links === undefined) || (needMentions && mentions === undefined);
    if (missingNative) {
        diagnostics.refreshed = true;
        try {
            await searchApi.refreshBacklink(client, id);
        } catch {
            // 刷新失败不阻断取数路径：继续重试与兜底。
        }
        const [retriedLinks, retriedMentions] = await Promise.all([
            needLinks && links === undefined ? searchApi.getBacklinkDoc(client, id, options.keyword, options.refTreeID) : Promise.resolve(null),
            needMentions && mentions === undefined ? searchApi.getBackmentionDoc(client, id, options.keyword, options.refTreeID) : Promise.resolve(null),
        ]);
        if (needLinks && links === undefined && hasBacklinkPayload(retriedLinks) && Array.isArray(retriedLinks.backlinks)) {
            links = retriedLinks.backlinks;
            diagnostics.nativeRecoveredAfterRefresh = true;
        }
        if (needMentions && mentions === undefined && hasMentionPayload(retriedMentions)) {
            mentions = retriedMentions.backmentions;
            diagnostics.nativeRecoveredAfterRefresh = true;
        }
    }

    const stillMissing = (needLinks && links === undefined) || (needMentions && mentions === undefined);
    if (!stillMissing) {
        return {
            backlinks: links ?? [],
            backmentions: mentions ?? [],
            ...(diagnostics.refreshed ? { backlinkDiagnostics: diagnostics } : {}),
        };
    }

    const refCounts = await countBacklinkRefs(client, id);
    diagnostics.refsTableBacklinkCount = refCounts.backlink;
    diagnostics.refsTableBackmentionCount = refCounts.mention;
    const [fallbackLinks, fallbackMentions] = await Promise.all([
        needLinks && links === undefined
            ? queryFallbackBacklinkRows(client, id, options.keyword, options.refTreeID)
            : Promise.resolve([] as unknown[]),
        needMentions && mentions === undefined
            ? queryFallbackBackmentionRows(client, id, options.keyword, options.refTreeID)
            : Promise.resolve([] as unknown[]),
    ]);
    return {
        backlinks: links ?? fallbackLinks,
        backmentions: mentions ?? fallbackMentions,
        fallbackUsed: true,
        sourcePayloadMissing: true,
        fallbackQuery: 'sql',
        resultConfidence: 'fallback',
        backlinkDiagnostics: diagnostics,
    };
}
