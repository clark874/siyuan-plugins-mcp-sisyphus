import type { SiYuanClient } from '../../api/client';
import type { PermissionManager } from '../../core/permissions';
import { getBlockKramdowns } from '../../api/block';
import { fullTextSearchBlock, querySQL, semanticSearchBlock } from '../../api/search';
import { ensurePermissionForAvId, extractAvRowLookup } from '../av/handlers';
import { escapeSqlString } from '../internal/context';
import type { ToolActionHandler } from '../internal/define-tool';
import { createJsonResult } from '../internal/shared';
import { attachKnowledgeContext, currentLiteratureRole, isLiteratureEvidenceRole, literatureRoleProjection, literatureRoleScheme, rerankKnowledgeCandidates } from '../search/retrieval';
import { LiteratureFindEvidenceSchema } from './schemas';

type Catalog = { id: string; av_id: string; box: string; root_id: string; title: string; projects?: string };
type DocumentRow = { id: string; box: string; path: string; content: string; updated: string };
type EvidenceRow = { id: string; root_id: string; box: string; content: string; type?: string; heading?: string; literature_role?: string; literature_role_digest?: string; updated?: string; decisionScore?: number };
type AvCell = { blockID?: string; text?: { content?: string }; mSelect?: Array<{ content?: string }>; number?: { content?: number }; select?: { content?: string } };
type AvColumn = { key?: { name?: string }; values?: AvCell[] };
const idPattern = /^\d{14}-[a-z0-9]{7}$/;
const quote = (value: string) => "'" + escapeSqlString(value) + "'";
const idsSql = (ids: string[]) => ids.map(quote).join(',');
const normalized = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const doiOf = (value: string) => normalized(value).replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi\s*:\s*)/i, '');
const projectKeys = (value: string) => value.split(/[,，;；\s/|]+/).filter(Boolean).map(normalized);
const link = (id: string) => `siyuan://blocks/${id}`;

/** 标记挂在真实 AV 块上，发现阶段不打开整张表。 */
export async function discoverLiteratureLibraries(client: SiYuanClient, permMgr: PermissionManager, projectId?: string) {
    const catalogs = await querySQL(client, `
        SELECT b.id, b.box, b.root_id, a.value AS av_id, d.content AS title,
            (SELECT p.value FROM attributes p WHERE p.block_id=b.id AND p.name='custom-literature-projects' LIMIT 1) AS projects
        FROM attributes a JOIN blocks b ON b.id=a.block_id JOIN blocks d ON d.id=b.root_id
        WHERE a.name='custom-literature-catalog' AND b.type='av' ORDER BY b.id LIMIT 51
    `) as Catalog[];
    if (catalogs.length > 50) throw Error('文献目录发现范围超限，不能判断唯一性。');
    const visible = catalogs.filter(row => idPattern.test(row.id) && idPattern.test(row.av_id) && permMgr.canRead(row.box));
    const libraries = [];
    for (const row of visible) {
        const projects = projectKeys(row.projects ?? '');
        const queryArgs = { catalogBlockId: row.id, ...(projectId ? { projectId } : {}) };
        const catalog = { catalogBlockId: row.id, avId: row.av_id, notebookId: row.box, documentId: row.root_id,
            title: row.title, url: link(row.id), projects,
            query: { tool: 'literature', operation: 'find_evidence', ...queryArgs } };
        if (!projectId || projects.includes(normalized(projectId))) {
            libraries.push({ ...catalog, association: projectId ? 'registered' : 'global' });
        } else if (!projects.length) {
            // 旧目录有时只在行上登记项目。候选需同时通过目录和绑定文档的权限检查。
            const rows = await readCatalog(client, permMgr, catalog);
            if (rows?.papers.some(item => item.projects.includes(normalized(projectId)))) {
                libraries.push({ ...catalog, association: 'row_candidate', registered: false });
            }
        }
    }
    return libraries;
}

function fieldText(value: AvCell): string {
    return value.text?.content ?? value.select?.content ?? value.mSelect?.map(item => item.content ?? '').join(', ')
        ?? (value.number?.content === undefined ? '' : String(value.number.content));
}

async function readCatalog(client: SiYuanClient, permMgr: PermissionManager, catalog: { avId: string; catalogBlockId: string }) {
    const permission = await ensurePermissionForAvId(client, permMgr, catalog.avId, 'read', {
        blockID: catalog.catalogBlockId, databaseBlocksOnly: true,
    });
    if (permission.denied) return null;
    const rows = extractAvRowLookup(permission.avData).rows;
    const bindings = rows.filter(row => row.sourceBlockID && idPattern.test(row.sourceBlockID));
    if (bindings.length > 2000) throw Error('文献目录超过本次读取上限，请按集合拆分目录。');
    const cellsByRow = new Map<string, Record<string, string>>();
    for (const column of (permission.avData as { keyValues?: AvColumn[] }).keyValues ?? []) {
        if (!column.key?.name) continue;
        for (const value of column.values ?? []) {
            if (!value.blockID) continue;
            const cells = cellsByRow.get(value.blockID) ?? {};
            cells[normalized(column.key.name)] = fieldText(value);
            cellsByRow.set(value.blockID, cells);
        }
    }
    const ids = [...new Set(bindings.flatMap(row => row.sourceBlockID ?? []))];
    const documents: DocumentRow[] = [];
    for (let start = 0; start < ids.length; start += 150) {
        documents.push(...await querySQL(client, `SELECT id, box, path, content, updated FROM blocks
            WHERE type='d' AND id IN (${idsSql(ids.slice(start, start + 150))}) LIMIT 150`) as DocumentRow[]);
    }
    const docs = new Map(documents.filter(doc => permMgr.canRead(doc.box)).map(doc => [doc.id, doc]));
    const papers = bindings.flatMap(({ rowID, sourceBlockID }) => {
        const doc = docs.get(sourceBlockID ?? '');
        if (!doc) return [];
        const cells = cellsByRow.get(rowID ?? '') ?? {};
        const get = (...names: string[]) => names.map(name => cells[normalized(name)]).find(Boolean) ?? '';
        const hash = (...names: string[]) => {
            const value = get(...names).trim().replace(/^sha256:/i, '');
            return /^[a-f0-9]{64}$/i.test(value) ? value.toLowerCase() : undefined;
        };
        return [{ rowId: rowID, catalogBlockId: catalog.catalogBlockId, documentId: doc.id, box: doc.box, path: doc.path, updated: doc.updated, url: link(doc.id),
            title: get('题名', '标题', '论文题名', 'title') || doc.content,
            author: get('作者', 'authors', 'author'), year: get('出版年份', '年份', 'year'),
            doi: get('DOI'), zoteroKey: get('Zotero 键', 'Zotero键', 'Zotero itemKey'),
            summary: get('摘要', '内容说明', 'abstract').slice(0, 600), topic: get('已核定专题', '主题', '专题目录'),
            journal: get('期刊', 'journal'), zoteroStatus: get('Zotero 同步状态', 'Zotero同步状态'),
            notebookLMStatus: get('NotebookLM 上传状态', 'NotebookLM状态'), reviewStatus: get('原文核验状态', '核验状态'),
            projects: projectKeys(get('所属项目', '项目', 'project')),
            fulltextStatus: get('全文状态'), version: get('正文版本'), sourceSha256: hash('原文哈希', '原文SHA256'),
            markdownSha256: /\.md$/i.test(get('来源MD绝对路径').trim()) ? hash('原文哈希', '原文SHA256') : undefined,
            pdfSha256: hash('PDF哈希'), workId: get('作品编号') }];
    });
    return { papers, rowCount: rows.length, unbound: rows.length - bindings.length };
}

type Paper = NonNullable<Awaited<ReturnType<typeof readCatalog>>>['papers'][number];

// 仅统计可读绑定，外部状态只按目录原值分组，不由键值或哈希推断。
function catalogSummary(papers: Paper[]) {
    const distribution = (values: string[]) => {
        const counts = new Map<string, number>();
        for (const value of values) if (value.trim()) counts.set(value.trim(), (counts.get(value.trim()) ?? 0) + 1);
        const groups = [...counts].sort((a, b) => b[1] - a[1]);
        return { top: groups.slice(0, 12).map(([value, count]) => ({ value: value.slice(0, 120), count })),
            otherGroups: Math.max(0, groups.length - 12), missing: values.filter(v => !v.trim()).length };
    };
    const fields = ['year', 'journal', 'topic', 'fulltextStatus', 'zoteroStatus', 'notebookLMStatus', 'reviewStatus'] as const;
    const gaps = ['doi', 'zoteroKey', 'fulltextStatus', 'year', 'journal', 'topic'] as const;
    return { basis: 'matching_readable_rows', matchingRows: papers.length,
        distinctDocuments: new Set(papers.map(p => p.documentId)).size,
        distributions: Object.fromEntries(fields.map(key => [key, distribution(papers.map(p => p[key]))])),
        projects: distribution(papers.flatMap(p => p.projects.length ? [...new Set(p.projects)] : [''])),
        gaps: Object.fromEntries(gaps.map(key => {
            const missing = papers.filter(p => !p[key].trim());
            return [key, { count: missing.length, examples: missing.slice(0, 3).map(p => ({ rowId: p.rowId, url: p.url })) }];
        })) };
}
const publicPaper = ({ path: _path, box: _box, ...paper }: Paper) => paper;

async function scopedRows(client: SiYuanClient, permMgr: PermissionManager, candidates: string[], papers: Paper[]) {
    const ids = [...new Set(candidates.filter(id => idPattern.test(id)))];
    if (!ids.length || !papers.length) return [];
    const docs = new Set(papers.map(paper => paper.documentId));
    const rows: EvidenceRow[] = [];
    for (let i = 0; i < ids.length; i += 100) {
        const part = ids.slice(i, i + 100);
        rows.push(...await querySQL(client, `SELECT b.id,b.root_id,b.box,b.content,b.type,b.updated,
        ${literatureRoleProjection},
        COALESCE((SELECT h.content FROM blocks h WHERE h.id=b.parent_id AND h.root_id=b.root_id AND h.type='h'),
            (SELECT h.content FROM blocks h WHERE h.root_id=b.root_id AND h.parent_id=b.parent_id
                AND h.type='h' AND h.sort<=b.sort ORDER BY h.sort DESC LIMIT 1)) AS heading
        FROM blocks b WHERE b.id IN (${idsSql(part)}) AND b.type IN ('p','m','c','t') LIMIT ${part.length}`) as EvidenceRow[]);
    }
    const byId = new Map(rows.filter(row => docs.has(row.root_id) && permMgr.canRead(row.box)
        && row.type !== 'h' && Boolean(row.content.trim())
        && (row.literature_role || (
            !/^(?:keywords?|key words|关键词|關鍵詞)\s*[:：]/i.test(row.content.trim()) &&
            !/^(?:\d+[.\s]*)?(?:references|bibliography|参考文献|參考文獻)\s*$/i.test(row.heading?.trim() ?? '')
        ))).map(row => [row.id, row]));
    return ids.flatMap(id => byId.get(id) ?? []);
}

const kernelIds = (data: { blocks?: Array<{ id?: string }> } | null | undefined) => (data?.blocks ?? []).flatMap(block => block.id ?? []);
const pathsFor = (papers: Paper[]) => [...new Set(papers.map(paper => paper.box + paper.path))];

function weave<T>(left: T[], right: T[]) {
    const items: T[] = [];
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
        if (i < left.length) items.push(left[i]);
        if (i < right.length) items.push(right[i]);
    }
    return items;
}

async function lexicalIds(client: SiYuanClient, terms: string[], papers: Paper[], pageSize: number) {
    const scores = new Map<string, number>();
    const failedDocuments = new Set<string>();
    const issues: Record<string, number> = {};
    const deadline = Date.now() + 24000;
    let retries = 0, recovered = 0, failed = 0;

    async function read(part: Paper[], query: string, retry = true, start = 1, ids = new Set<string>(), expected = false): Promise<{ ids: Set<string>; complete: boolean }> {
        const paths = pathsFor(part);
        let reason = 'page_limit';
        let page = start;
        for (; page <= 8; page++) {
            if (Date.now() >= deadline) { reason = 'time_limit'; break; }
            try {
                const data = await fullTextSearchBlock(client, { query, paths, page, pageSize });
                if (!Array.isArray(data?.blocks)) { reason = 'invalid_response'; break; }
                const before = ids.size;
                const hits = kernelIds(data);
                hits.forEach(id => ids.add(id));
                // 思源按文档分组时一页可展开超过 pageSize 个块，页数优先于块数。
                const more = Number.isFinite(data.pageCount) ? page < data.pageCount
                    : Number.isFinite(data.matchedBlockCount) ? ids.size < data.matchedBlockCount : undefined;
                if (ids.size === before && (expected || more || hits.length)) { reason = 'page_stalled'; break; }
                if (!(more ?? hits.length >= pageSize)) return { ids, complete: true };
                expected = more === true;
            } catch (error) {
                const message = error instanceof Error ? error.message : '';
                reason = /timeout/i.test(message) ? 'timeout' : /^HTTP error: 4/.test(message) ? 'request_denied'
                    : message.startsWith('SiYuan API error:') ? 'kernel_error' : 'request_failed';
                break;
            }
        }
        // 不回显内核原始错误。只对失败的词项缩窗一次，保留已取得的页，按块去重。
        issues[reason] = (issues[reason] ?? 0) + 1;
        if (retry && !['request_denied', 'page_limit', 'time_limit'].includes(reason) && Date.now() < deadline) {
            retries++;
            // 单篇无法继续缩窗。只重试停下的页，保留此前页的排序、去重与总页数上限。
            if (part.length === 1) {
                const resumed = await read(part, query, false, page, ids, expected);
                if (resumed.complete) recovered++;
                return resumed;
            }
            const half = Math.ceil(part.length / 2);
            let complete = true;
            for (let i = 0; i < part.length; i += half) {
                const child = await read(part.slice(i, i + half), query, false);
                child.ids.forEach(id => ids.add(id));
                complete &&= child.complete;
            }
            if (complete) recovered++;
            return { ids, complete };
        }
        failed++;
        part.forEach(doc => failedDocuments.add(doc.documentId));
        return { ids, complete: false };
    }

    for (let i = 0; i < papers.length; i += 25) {
        const part = papers.slice(i, i + 25);
        const batch = await Promise.all(terms.map(query => read(part, query)));
        for (const { ids } of batch) [...ids].forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (61 + rank)));
    }
    return { failedDocuments: [...failedDocuments], ids: [...scores].sort((a, b) => b[1] - a[1]).map(([id]) => id),
        failed, retries, recovered, issues };
}

export const findLiteratureEvidence: ToolActionHandler = async ({ client, permMgr, rawArgs }) => {
    const args = LiteratureFindEvidenceSchema.parse(rawArgs);
    await permMgr.reload();
    const allCatalogs = await discoverLiteratureLibraries(client, permMgr);
    const project = args.projectId && normalized(args.projectId);
    const catalogs = allCatalogs.filter(c => (!args.catalogBlockId || c.catalogBlockId === args.catalogBlockId)
        && (!project || !c.projects.length || c.projects.includes(project)));
    const result = (status: string, payload: Record<string, unknown> & { retrieval?: Record<string, unknown> } = {}) => {
        const scope = args.catalogBlockId || project ? 'restricted' : 'readable_catalogs';
        const blocks = Array.isArray(payload.evidence) ? payload.evidence : [];
        const located = (status === 'found' || status === 'no_evidence') && !blocks.length
            && Array.isArray(payload.papers) && payload.papers[0];
        const stage = blocks.length ? 'source_read_back' : located ? 'identity_only' : 'no_readback';
        const next = payload.partial || status === 'catalog_unavailable' || status === 'retrieval_incomplete'
            ? '读取不完整，先核查权限、失败文档与截断范围，不能据此判缺。'
            : blocks.length ? '核对原文上下文、版本与主张。已回读的片段不自动等于已核证。'
            : located ? '已定位文档。按 readDocument 分窗读正文，或加原语关键词查段落。'
            : status === 'ambiguous' || status === 'catalog_selection_required' ? '先核对目录及版本，按目录或文档 ID 精确选本。'
            : status === 'no_evidence' ? '未命中段落。检查分页、原语关键词和已定位正文，不能推断文献缺失。'
            : status === 'catalog' ? '先确认候选身份，再按文档 ID 和原语关键词查正文。'
            : scope === 'restricted' ? '仅当前范围未命中。任务允许时另查可读全局目录，保留身份和版本条件。'
            : '核对目录可用性、题名变体和本机原件。仍有证据缺口再外查，不能推断论文不存在。';
        return createJsonResult({ status, readOnly: true, source: 'siyuan_literature', ...payload,
            reuse: { stage, scope, next, ...(located ? { readDocument: { tool: 'document', operation: 'get_doc',
                args: { id: located.documentId, includeBlockIds: true } } } : {}) },
            retrieval: { ...payload.retrieval, roleScheme: literatureRoleScheme } });
    };
    if (!catalogs.length) return result(args.catalogBlockId ? 'catalog_not_found' : 'catalog_missing', { catalogs: [] });
    const doi = args.doi ?? (args.query && /^10\.\d{4,9}\/\S+$/.test(doiOf(args.query)) ? args.query : undefined);
    const exact = Boolean(args.documentId || doi || args.title || args.zoteroKey || args.sourceSha256 || args.pdfSha256 || args.sourceVersion);
    const limit = args.limit ?? 20;
    const offset = args.offset ?? 0;
    if (catalogs.length > 1 && !exact && !project && !args.titleContains) return result('catalog_selection_required', { catalogs });
    // 跨目录先查书目，歧义未决时不读全文。任一目录不可核实时不能断言唯一或缺失。
    const papers: Paper[] = [];
    let empty = true;
    let inventory: { rowCount: number; unbound: number; unresolvedOrUnreadable: number } | undefined;
    for (const candidate of catalogs) {
        const registered = await readCatalog(client, permMgr, candidate).catch(() => null);
        if (!registered) return result('catalog_unavailable', { partial: true, catalogs });
        if (registered.rowCount) empty = false;
        if (catalogs.length === 1 && !project) inventory = { rowCount: registered.rowCount, unbound: registered.unbound,
            unresolvedOrUnreadable: registered.rowCount - registered.unbound - registered.papers.length };
        papers.push(...registered.papers.filter(paper => (!project || paper.projects.includes(project))
            && (!args.documentId || paper.documentId === args.documentId)
            && (!doi || doiOf(paper.doi) === doiOf(doi))
            && (!args.title || normalized(paper.title) === normalized(args.title))
            && (!args.sourceSha256 || paper.sourceSha256 === args.sourceSha256.toLowerCase())
            && (!args.pdfSha256 || paper.pdfSha256 === args.pdfSha256.toLowerCase())
            && (!args.sourceVersion || paper.version.trim() === args.sourceVersion)
            && (!args.titleContains || normalized(paper.title).includes(normalized(args.titleContains)))
            && (!args.zoteroKey || normalized(paper.zoteroKey) === normalized(args.zoteroKey))
            && (!args.author || normalized(paper.author).includes(normalized(args.author)))
            && (!args.year || paper.year === String(args.year))));
    }
    const matches = catalogs.filter(c => papers.some(p => p.catalogBlockId === c.catalogBlockId));
    const catalog = matches[0] ?? catalogs[0];
    const page = { papers: papers.slice(offset, offset + limit).map(publicPaper), totalMatches: papers.length,
        evidence: [], offset, hasMore: offset + limit < papers.length, nextOffset: offset + limit < papers.length ? offset + limit : null };
    const overview = !exact && !args.query && !args.keywords?.length
        ? { summary: { inventory, ...catalogSummary(papers) } } : {};
    if (!papers.length) return result(empty && !exact && !args.query && !args.keywords?.length
        ? 'catalog_empty' : 'not_found', { ...overview, catalogs, papers: [], evidence: [] });
    if (exact && new Set(papers.map(paper => paper.documentId)).size > 1) return result('ambiguous', { ...page, catalogs: matches });
    if (matches.length > 1) return result('catalog_selection_required', { ...page, catalogs: matches });
    const query = doi && !args.doi ? undefined : args.query;
    if (!query && !args.keywords?.length) return result(exact ? 'found' : 'catalog', { ...overview,
        catalog, papers: papers.slice(offset, offset + limit).map(publicPaper), totalMatches: papers.length, evidence: [],
        offset, hasMore: offset + limit < papers.length, nextOffset: offset + limit < papers.length ? offset + limit : null,
    });
    const terms = [...new Set(args.keywords?.length ? args.keywords : [query!])];
    const semanticQuery = query ?? terms.join(' ');
    const byDocument = new Map(papers.map(paper => [paper.documentId, paper]));
    const pageSize = 100;
    const initial = await lexicalIds(client, terms, papers, pageSize);
    const lexical = await scopedRows(client, permMgr, initial.ids, papers);
    let vectorRows: EvidenceRow[] = [];
    let vectorStatus = 'not_requested';
    let vectorPageTruncated = false;
    let vectorCoverage: { indexed: number; untagged: number } | undefined;
    if (args.semantic) {
        if (papers.length > 150) vectorStatus = 'scope_too_large';
        else try {
            const stats = await querySQL(client, `SELECT count(*) AS indexed,
                coalesce(sum(CASE WHEN coalesce(e.space,'')='' THEN 1 ELSE 0 END),0) AS untagged
                FROM block_embeddings e JOIN blocks b ON b.id=e.id
                WHERE b.root_id IN (${idsSql(papers.map(paper => paper.documentId))}) AND length(e.embedding)>0`)
                .catch(() => []);
            const row = stats[0] as { indexed?: number; untagged?: number } | undefined;
            if (typeof row?.indexed === 'number' && typeof row.untagged === 'number') {
                vectorCoverage = { indexed: row.indexed, untagged: row.untagged };
            }
            // 内核语义接口可调用其自带的外部精排。这里仅允许向量补召回。
            const configuration = await client.requestRead<{ conf?: { ai?: { rerank?: { enabled?: boolean } } } }>('/api/system/getConf', {});
            if (!configuration?.conf?.ai) vectorStatus = 'configuration_unavailable';
            else if (configuration.conf.ai.rerank?.enabled) vectorStatus = 'kernel_rerank_enabled';
            else {
                const semantic = await semanticSearchBlock(client, { query: semanticQuery, paths: pathsFor(papers), page: 1, pageSize });
                vectorPageTruncated = kernelIds(semantic).length >= pageSize || Number(semantic?.matchedBlockCount) > kernelIds(semantic).length;
                const hits = [...new Set(kernelIds(semantic))];
                const checked = new Map(lexical.map(row => [row.id, row]));
                for (const row of await scopedRows(client, permMgr, hits.filter(id => !checked.has(id)), papers)) checked.set(row.id, row);
                vectorRows = hits.flatMap(id => {
                    const row = checked.get(id);
                    return row && permMgr.canRead(row.box) ? [row] : [];
                });
                vectorStatus = vectorRows.length ? 'candidates' : 'no_candidates';
            }
        } catch {
            vectorStatus = 'unavailable';
        }
    }
    const lexicalFailures = initial.failed;
    const vectorIds = new Set(vectorRows.map(row => row.id));
    const localIds = new Set(lexical.map(row => row.id));
    // 仅融合已通过范围与权限核验的正文块，不按论文数或输出数截断召回池。
    const scoped = [...new Map(weave(lexical, vectorRows).map(row => [row.id, row])).values()];
    const candidates = scoped.filter(isLiteratureEvidenceRole);
    let rerank: Record<string, unknown> = { status: 'not_requested' };
    let rerankPartial = false;
    let ranked = candidates.map(row => ({ ...row }));
    // 分窗扩展本地覆盖，外发上限仍为一次词项窗口加可选向量窗口。
    const budget = pageSize * (terms.length + (args.semantic ? 1 : 0));
    if (args.rerank && ranked.length > budget) {
        rerankPartial = true;
        rerank = { status: 'skipped', reason: 'candidate_budget', budget, ordering: 'original_recall' };
    } else if (args.rerank && ranked.length) {
        const batches: EvidenceRow[][] = [];
        for (let start = 0; start < ranked.length; start += 10) batches.push(ranked.slice(start, start + 10));
        const statuses: Array<Record<string, unknown>> = [];
        let nextBatch = 0;
        await Promise.all(Array.from({ length: Math.min(3, batches.length) }, async () => {
            while (nextBatch < batches.length) {
                const index = nextBatch++;
                const batch = batches[index];
                try {
                    await attachKnowledgeContext(client, permMgr, batch, true);
                    statuses[index] = { batch: index + 1, candidates: batch.length,
                        ...await rerankKnowledgeCandidates(client, permMgr, semanticQuery, batch) };
                } catch {
                    statuses[index] = { batch: index + 1, candidates: batch.length,
                        status: 'fallback', reason: 'context_or_rerank_unavailable', rankedCount: 0 };
                }
            }
        }));
        const scored = batches.flat().filter(row => typeof row.decisionScore === 'number');
        rerankPartial = statuses.some(batch => batch.status !== 'applied') || scored.length !== candidates.length;
        // 某批失败时保留原召回顺序，不把未评分块混作完整精排。
        if (!rerankPartial) {
            const originalRanks = new Map(candidates.map((row, index) => [row.id, index]));
            ranked = batches.flat().sort((a, b) => b.decisionScore! - a.decisionScore!
                || originalRanks.get(a.id)! - originalRanks.get(b.id)!);
        }
        rerank = { status: rerankPartial ? 'partial' : 'applied', rankedCount: scored.length,
            candidateCount: candidates.length, batchSize: 10, concurrency: 3, batches: statuses,
            ordering: rerankPartial ? 'original_recall' : 'global_decision_score' };
    }
    await permMgr.reload();
    const chosen = (await scopedRows(client, permMgr, ranked.slice(offset, offset + limit).map(row => row.id), papers))
        .filter(isLiteratureEvidenceRole);
    if (!permMgr.canRead(catalog.notebookId)) return result('catalog_unavailable');
    const texts = chosen.length ? await getBlockKramdowns(client, chosen.map(row => row.id)).catch(() => ({} as Record<string, string>)) : {};
    const evidence = chosen.flatMap(row => typeof texts?.[row.id] === 'string' && texts[row.id].trim() ? [{
        documentId: row.root_id, blockId: row.id, url: link(row.id), heading: row.heading ?? '', updated: row.updated,
        contentRole: currentLiteratureRole(row),
        roleBasis: !row.literature_role ? 'unmarked' : currentLiteratureRole(row) === 'unknown' ? 'stale' : 'marked',
        locator: { kind: 'siyuan_block', markdownSha256: byDocument.get(row.root_id)?.markdownSha256,
            pdfSha256: byDocument.get(row.root_id)?.pdfSha256, pdfPageStatus: 'unchecked' },
        text: texts[row.id].slice(0, 1800), textTruncated: texts[row.id].length > 1800, evidenceStatus: 'source_read_back',
        ...(ranked.find(item => item.id === row.id)?.decisionScore !== undefined
            ? { decisionScore: ranked.find(item => item.id === row.id)!.decisionScore } : {}),
        channels: [localIds.has(row.id) ? 'fulltext' : '', vectorIds.has(row.id) ? 'semantic' : ''].filter(Boolean),
    }] : []);
    const outputDocuments = new Set(evidence.map(row => row.documentId));
    const hasMore = offset + limit < ranked.length;
    const semanticIncomplete = Boolean(args.semantic) && !['candidates', 'no_candidates'].includes(vectorStatus);
    const readbackIncomplete = evidence.length < Math.min(limit, Math.max(0, ranked.length - offset));
    return result(evidence.length ? 'found' : lexicalFailures || semanticIncomplete || readbackIncomplete ? 'retrieval_incomplete' : 'no_evidence', {
        catalog, papers: papers.filter(paper => (exact || outputDocuments.has(paper.documentId)) && permMgr.canRead(paper.box)).map(publicPaper), evidence,
        offset, totalCandidates: ranked.length, hasMore, nextOffset: hasMore ? offset + limit : null,
        partial: Boolean(lexicalFailures) || semanticIncomplete || rerankPartial || readbackIncomplete,
        retrieval: { semantic: vectorStatus, ...(vectorCoverage ? { vectorCoverage } : {}), rerank, lexicalFailures,
            failedDocuments: initial.failedDocuments.filter(id => permMgr.canRead(byDocument.get(id)!.box)),
            lexicalRetries: initial.retries, lexicalRecovered: initial.recovered, lexicalIssues: initial.issues,
            candidateCount: candidates.length, filteredByContentRole: scoped.length - candidates.length,
            candidateDocuments: new Set(candidates.map(row => row.root_id)).size,
            inspectedDocuments: outputDocuments.size, scopeDocuments: byDocument.size, pageSize,
            recallMayHaveMore: Boolean(lexicalFailures) || vectorPageTruncated,
            paginationScope: 'recalled_candidates', coverage: 'bounded_retrieval_pages' } });
};
