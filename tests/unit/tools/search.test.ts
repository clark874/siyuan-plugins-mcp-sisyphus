import { describe, expect, it, vi } from 'vitest';

import { buildDefaultToolConfig } from '@/core/config';
import { normalizeFullTextSearchResult } from '@/core/normalize';
import { readKnowledgeSupersessions } from '@/core/knowledge-relations';
import { slimToolResult } from '@/core/slim-response';
import { callSearchTool, filterBacklinkResultByPermission, filterFullTextSearchResultByPermission, listSearchTools } from '@/tools/search';
import { callTagTool } from '@/tools/tag';
import { assertReadOnlySql, getBacklinksWithDiagnostics } from '@/tools/search/sql-builder';
import { createMockClient } from '../../helpers/mock-client';
import { parseResult } from '../../helpers/parse-result';

describe('search SQL read-only guard', () => {
    it('allows SELECT and WITH queries whose main statement is SELECT', () => {
        expect(() => assertReadOnlySql('SELECT * FROM blocks LIMIT 1')).not.toThrow();
        expect(() => assertReadOnlySql(`
            WITH recent AS (
                SELECT id FROM blocks WHERE content LIKE 'DELETE is just text'
            )
            SELECT * FROM recent LIMIT 10;
        `)).not.toThrow();
        expect(() => assertReadOnlySql(`
            -- leading comments are ignored
            WITH RECURSIVE tree(id) AS NOT MATERIALIZED (
                SELECT id FROM blocks WHERE id = 'root'
                UNION ALL
                SELECT b.id FROM blocks b JOIN tree t ON b.parent_id = t.id
            )
            SELECT id FROM tree LIMIT 20
        `)).not.toThrow();
    });

    it('rejects mutation statements hidden behind WITH CTEs or additional statements', () => {
        const forbidden = [
            'WITH doomed AS (SELECT id FROM blocks LIMIT 1) DELETE FROM blocks WHERE id IN doomed',
            'WITH renamed AS (SELECT id FROM blocks LIMIT 1) UPDATE blocks SET content = "x"',
            'WITH copied AS (SELECT id FROM blocks LIMIT 1) INSERT INTO blocks(id) SELECT id FROM copied',
            'SELECT * FROM blocks LIMIT 1; DELETE FROM blocks WHERE id = "x"',
        ];

        for (const stmt of forbidden) {
            expect(() => assertReadOnlySql(stmt)).toThrow(/Only SELECT statements/);
        }
    });

    it('blocks unsafe CTE SQL before calling the SiYuan query endpoint', async () => {
        const request = vi.fn();
        const client = createMockClient({ request });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: () => true,
            canDelete: () => true,
            get: () => 'rwd',
            getAll: () => ({}),
        };

        const result = await callSearchTool(client, {
            action: 'query_sql',
            stmt: 'WITH doomed AS (SELECT id FROM blocks LIMIT 1) DELETE FROM blocks WHERE id IN doomed',
        }, buildDefaultToolConfig().search, permMgr as never);

        const parsed = parseResult(result);
        expect(parsed.error.message).toMatch(/Only SELECT statements/);
        expect(request).not.toHaveBeenCalled();
    });

    it('rejects query_sql maxRows above the hard output ceiling', async () => {
        const request = vi.fn();
        const client = createMockClient({ request });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: () => true,
            canDelete: () => true,
            get: () => 'rwd',
            getAll: () => ({}),
        };

        const result = await callSearchTool(client, {
            action: 'query_sql',
            stmt: 'SELECT * FROM blocks LIMIT 1001',
            maxRows: 1001,
        }, buildDefaultToolConfig().search, permMgr as never);

        expect(result.isError).toBe(true);
        expect(request).not.toHaveBeenCalled();
    });
});

describe('search tool filtering', () => {
    it('多词零结果后按词元回退，折叠正文相同的可读块并保留来源', async () => {
        const content = '坐标合流保留原方程';
        const long = { id: 'container', box: 'allowed', rootID: 'doc-a', path: '/a.sy', hPath: '/父/长路径', type: 'i', content };
        const short = { id: 'paragraph', box: 'allowed', rootID: 'doc-a', path: '/a.sy', hPath: '/同一文档', type: 'p', content };
        const other = { ...short, id: 'other-document', rootID: 'doc-b', path: '/b.sy', hPath: '/独立文档' };
        const request = vi.fn(async (endpoint: string, body: Record<string, unknown>) => {
            if (endpoint === '/api/search/fullTextSearchBlock') {
                const blocks = body.method === 1 ? [long, short, other, { ...short, id: 'outside', box: 'blocked', content: '偏R²' }] : [];
                return { blocks, matchedBlockCount: blocks.length, pageCount: 1 };
            }
            if (endpoint === '/api/query/sql') return [long, short, other];
            return { notebooks: [] };
        });
        const permMgr = { reload: async () => {}, canRead: (id: string) => id === 'allowed', getAll: () => ({ blocked: 'none' }) };
        const client = createMockClient({ request });
        const args = { action: 'fulltext', query: '坐标合流 偏R²', paths: ['allowed'] };
        const response = await callSearchTool(client, args, buildDefaultToolConfig().search, permMgr as never);
        const result = parseResult(slimToolResult(response, { category: 'search', action: 'fulltext' }));
        expect(request).toHaveBeenCalledWith('/api/search/fullTextSearchBlock', expect.objectContaining({
            method: 1, query: '"坐标合流" OR "偏R²"', paths: ['allowed'],
        }));
        expect(result).toMatchObject({
            confidence: 'weak', matchedTokens: ['坐标合流'], unmatchedTokens: ['偏R²'], duplicatesCollapsed: 1,
            data: [{ id: 'paragraph', duplicateSources: [{ id: 'container', rootId: 'doc-a' }] }, { id: 'other-document' }],
        });
        const withoutFallback = parseResult(await callSearchTool(client, { ...args, keywordFallback: false }, buildDefaultToolConfig().search, permMgr as never));
        expect(withoutFallback).toMatchObject({ confidence: 'none', absenceEstablished: false, negativeResultScope: 'current_query_and_scope', data: [], unmatchedTokens: ['坐标合流', '偏R²'] });
        expect(withoutFallback.queryHint).toContain('不等于库中不存在');
    });

    it('长中文主张通过分词召回，并区分已核验证据、来源核对和草稿', async () => {
        const verified = { id: '20261101000000-proved1', root_id: 'inside', box: 'allowed', path: '/inside.sy', type: 'p', content: '已核验推导结论' };
        const executed = { ...verified, id: '20261101000000-execut1', content: '已有执行记录' };
        const draft = { ...verified, id: '20261101000000-draft01', content: '新方案草稿' };
        const sourceChecked = { ...verified, id: '20261101000000-source1', content: '统计识别条件的早期定理' };
        const ref = { ...verified, id: '20261101000000-ref0001' };
        const outside = { ...verified, id: '20261101000000-cover01', path: '/outside.sy' };
        const decision = { ...verified, id: '20261101000000-decide1', content: '经裁决排除在当前稿件之外' };
        const warning = { ...verified, id: '20261101000000-warn001', content: '证据范围警告' };
        const erratum = { ...warning, id: '20261101000000-errat01' };
        const archivedPending = { ...verified, id: '20261101000000-extern1', content: '外部研究的识别结果' };
        const relationId = '20261101000000-link001';
        const query = '这篇论文回顾交叉滞后理论与统计识别条件；识别';
        let blocks = [draft, ref, executed, verified, decision, sourceChecked, archivedPending];
        const attr = (block: { id: string }, name: string, value: string) => ({ block_id: block.id, name, value });
        const request = vi.fn(async (endpoint: string, body: Record<string, unknown>) => {
            if (endpoint === '/api/search/semanticSearchBlock' || endpoint === '/api/search/fullTextSearchBlock') {
                expect(body.paths).toEqual(['allowed/inside.sy']);
                if (endpoint === '/api/search/semanticSearchBlock' || body.method !== 1) {
                    expect(body.query).toBe(query);
                    return { blocks: [] };
                }
                expect(body.query).toMatch(/"识别"/u);
                expect(body.query).not.toContain(query);
                return { blocks, matchedBlockCount: blocks.length, pageCount: 1 };
            }
            const stmt = String(body.stmt);
            if (stmt.includes('prior_art_project_paths')) return [verified, outside];
            if (stmt.includes('SELECT block_id, def_block_id FROM refs')) return [{ block_id: ref.id, def_block_id: outside.id }];
            if (stmt.includes('namespace_trust_metadata')) return [
                attr(draft, 'custom-verification-status', 'draft'),
                attr(verified, 'custom-verification-status', 'evidence-verified'),
                attr(verified, 'custom-verification-evidence', '复算记录'),
                attr(executed, 'custom-verification-status', 'execution-verified'),
                attr(executed, 'custom-verification-evidence', '执行记录'),
                attr(sourceChecked, 'custom-atom-type', 'summary'),
                attr(sourceChecked, 'custom-verification-status', 'source-checked'),
                attr(decision, 'custom-atom-type', 'decision'),
                attr(decision, 'custom-verification-status', 'source-checked'),
                attr(warning, 'custom-atom-type', 'warning'),
                attr(warning, 'custom-verification-status', 'source-checked'),
                attr(archivedPending, 'custom-verification-status', 'evidence-verified'),
                attr(archivedPending, 'custom-verification-evidence', '外部研究报告'),
                attr(archivedPending, 'custom-source-archive-state', 'external-reported'),
                attr(verified, 'custom-prior-art-anchors', 'breusch1999:moment-redundancy'),
                attr(verified, 'custom-knowledge-project-id', 'research'),
            ];
            if (stmt.includes('SELECT id, root_id, box, path, hpath, type, subtype, name, alias, content, markdown,') && stmt.includes('FROM blocks WHERE id IN')) {
                expect(stmt).toContain("scope.value='research'");
                return [draft, ref, verified, outside, executed, decision, sourceChecked, archivedPending];
            }
            if (stmt.includes('prior_art_anchor_rows')) return [
                { id: verified.id, box: 'allowed', anchors: 'breusch1999:moment-redundancy', workstream: '一线' },
                { id: executed.id, box: 'allowed', anchors: 'breusch1999:moment-redundancy', workstream: '二线' },
                { id: outside.id, box: 'hidden', anchors: 'breusch1999:moment-redundancy', workstream: '隐藏线' },
            ];
            if (stmt.includes('FROM attributes anchor') && stmt.includes("kind.value IN ('erratum-for')")) return [{
                relation_id: relationId, relation_box: 'allowed', kind: 'erratum-for',
                from_id: erratum.id, from_box: 'allowed', from_type: 'warning',
                to_id: verified.id, to_box: 'allowed', to_type: 'evidence',
            }];
            if (stmt.includes('FROM attributes anchor')) return [{
                relation_id: relationId, relation_box: 'allowed', kind: 'constrained-by',
                from_id: verified.id, from_box: 'allowed', from_type: 'claim',
                to_id: warning.id, to_box: 'allowed', to_type: 'warning',
            }];
            if (stmt.includes('prior_art_guard_targets')) return [warning];
            return [];
        });
        const permMgr = { reload: async () => {}, canRead: (box: string) => box !== 'hidden', getAll: () => ({}) };
        const run = async () => parseResult(await callSearchTool(createMockClient({ request }), {
            action: 'knowledge', retrievalMode: 'prior_art', namespaceMode: 'off', query, paths: ['/inside.sy'], projectId: 'research',
        }, buildDefaultToolConfig().search, permMgr as never));
        expect(await run()).toMatchObject({
            retrievalMode: 'prior_art',
            keywordFallback: { status: 'applied', tokens: expect.arrayContaining(['识别']) },
            priorArt: {
                scope: { projectId: 'research', searchedProjectPathCount: 1 },
                recordedVerifiedCandidates: 2, recordedSourceCheckedCandidates: 2, excludedUnverified: 2, noveltyEstablished: false,
                unverifiedLeads: [{ id: draft.id, reviewRequired: true }],
                precedents: [{ id: verified.id }, { id: executed.id }],
                sourceCheckedPrecedents: [{ id: sourceChecked.id, verificationStatus: 'source-checked' }],
                warnings: [{ id: warning.id, viaRelation: [{ fromId: verified.id, relationBlockId: relationId }] }],
                decisions: [{ id: decision.id, verificationStatus: 'source-checked' }],
                pendingArchive: [{ id: archivedPending.id, sourceArchiveState: 'external-reported', priorArtReview: 'archive_pending' }],
                claimDiagnostics: [{ rule: 'cross_workstream_duplicate_claim', ids: [verified.id, executed.id], value: 'breusch1999:moment-redundancy' }],
            },
            errataByBlockId: { [verified.id]: [{ erratumId: erratum.id, relationBlockId: relationId }] },
            data: [{ id: verified.id, verificationStatus: 'evidence-verified', verificationEvidence: '复算记录' }, { id: executed.id }],
        });

        blocks = [sourceChecked];
        const sourcesOnly = await run();
        expect(sourcesOnly).toMatchObject({
            data: [], confidence: 'weak', matchedTokens: ['识别'],
            priorArt: { sourceCheckedPrecedents: [{ id: sourceChecked.id }] },
        });
        expect(sourcesOnly).not.toHaveProperty('negativeResultScope');
    });

    it('本地先例查询覆盖后续项目路径，按原范围续查且不调用向量服务', async () => {
        const paths = Array.from({ length: 401 }, (_, i) => ({ box: 'allowed', path: '/p' + (i + 1) + '.sy' }));
        const target = { ...paths[104], id: '20261101000000-source1', type: 'p', content: '起点变化' };
        const request = vi.fn(async (endpoint: string, body: { stmt: string; paths: string[] }) => {
            if (endpoint === '/api/search/fullTextSearchBlock') {
                return { blocks: body.paths.includes('allowed/p105.sy') ? [target] : [] };
            }
            const stmt = body.stmt;
            if (stmt.includes('prior_art_project_paths')) {
                const after = Number(stmt.match(/'\/p(\d+)\.sy'/)?.[1] ?? 0);
                return paths.slice(after, after + 101);
            }
            if (stmt.includes('FROM blocks WHERE id IN')) return [target];
            if (stmt.includes('namespace_trust_metadata')) return [
                { block_id: target.id, name: 'custom-verification-status', value: 'source-checked' },
            ];
            return [];
        });
        const perm = { reload: async () => {}, canRead: () => true, getAll: () => ({}) };
        const search = async (projectPathCursor?: string, query = '起点变化') => parseResult(await callSearchTool(
            createMockClient({ request }), { action: 'knowledge', retrievalMode: 'prior_art', localOnly: true,
                projectId: 'research', namespaceMode: 'off', query, projectPathCursor },
            buildDefaultToolConfig().search, perm as never));
        const first = await search();
        expect(first).toMatchObject({ partial: true, dataEgress: false, externalCost: false, priorArt: {
            sourceCheckedPrecedents: [{ id: target.id }], scope: { searchedProjectPathCount: 400, projectPathWindowTruncated: true },
        } });
        const next = first.priorArt.scope.nextProjectPathCursor;
        expect(await search(next)).toMatchObject({ priorArt: { scope: { searchedProjectPathCount: 1, projectPathWindowTruncated: false } } });
        expect((await search(next, '其他问题')).error.message).toContain('游标无效');
        expect(request.mock.calls.some(([url]) => url === '/api/search/semanticSearchBlock')).toBe(false);
    });

    it('跨项目检索保留被引历史段落的待核身份，并按可读窗口翻页', async () => {
        const id = '20261101000000-test001';
        const request = vi.fn(async (_endpoint: string, { stmt }: { stmt: string }) => {
            if (!stmt.includes('research_candidates')) return [];
            expect(stmt).toContain('LIMIT 2 OFFSET 1');
            expect(stmt).toContain("b.box NOT IN ('blocked')");
            return [{ id, box:'allowed', projectId:'旧项目' }, { id:'20261101000000-test002', box:'allowed' }];
        });
        const perm = { reload: async () => {}, canRead: () => true, getAll: () => ({ blocked:'none' }) };
        const result = parseResult(await callSearchTool(createMockClient({ request }), {
            action:'knowledge', intent:'reuse_opportunity', problem:'残差投影', projectId:'新项目', page:2, pageSize:1,
        }, buildDefaultToolConfig().search, perm as never));
        expect(result).toMatchObject({ pagination:{ nextPage:3 }, candidates:[{
            id, projectBasis:'inherited', candidateBasis:'historical_block', needsVerification:true, conditions:null,
        }] });
    });

    it('双向路径不经共同假设折返，反例仅作限制提示', async () => {
        const ids = ['theorem', 'assumpt', 'special', 'sibling', 'counter'].map(k => '20261101000000-' + k);
        const edge = (kind: string, from: number, to: number, fromType = 'theorem', toType = 'theorem') => ({
            kind, from_id: ids[from], to_id: ids[to], from_type: fromType, to_type: toType,
            relation_id: '20261101000000-edge0' + from + to, relation_box:'ok', from_box:'ok', to_box:'ok',
        });
        const request = vi.fn(async (_endpoint: string, { stmt }: { stmt: string }) => {
            if (stmt.includes('SELECT b.id,b.box FROM blocks')) return [{ id: ids[0], box:'ok' }];
            if (stmt.includes('research_nodes')) return ids.map(id => ({ id, box:'ok', name:'test-id', preview:'路径定义　正文' }));
            if (stmt.includes('edge.id AS relation_id')) return [
                edge('assumes',0,1,'theorem','assumption'), edge('specializes',2,0),
                edge('assumes',3,1,'theorem','assumption'), edge('refutes',4,0,'counterexample'),
            ];
            return [];
        });
        const perm = { reload: async () => {}, canRead: () => true, getAll: () => ({}) };
        const result = parseResult(await callSearchTool(createMockClient({ request }), {
            action:'impact', id:ids[0], direction:'both', depth:16, limit:500, includeKinds:['assumes','specializes','refutes'],
        }, buildDefaultToolConfig().search, perm as never));
        expect(result).toMatchObject({ upstream:[ids[1]], downstream:[ids[2]], restrictions:[{ kind:'refutes' }],
            partial:false, depthLimitReached:false });
        expect(result.sourceIndexMarkdown).toContain(`[路径定义](siyuan://blocks/${ids[0]})`);
        expect(result.mermaid).toContain('路径定义');
        expect(result.mermaid).toContain(`click n${ids[0]} "siyuan://blocks/${ids[0]}"`);
    });

    it('按目录和原子元数据分页，只返回可读块', async () => {
        const root = '20261101000000-root001';
        const indexed = { id: 'record', box: 'allowed', root_id: root, project_id: 'research', name: 'origin', alias: '别名',
            atom_type: 'method', workstream: '实验', verification_status: 'source-checked' };
        const request = vi.fn(async (_endpoint: string, { stmt }: { stmt: string }) => {
            expect(stmt).toContain("scope.value='research'");
            expect(stmt).toContain(`b.root_id IN ('${root}')`);
            expect(stmt).toContain("atom.value IN ('method')");
            expect(stmt).toContain("workstream.value='实验'");
            expect(stmt).toContain("verification.value='source-checked'");
            expect(stmt).toContain("b.box NOT IN ('blocked')");
            expect(stmt).toContain('LIMIT 2 OFFSET 1');
            return [indexed, { ...indexed, id: 'private', box: 'blocked' }];
        });
        const permMgr = { reload: async () => {}, canRead: (id: string) => id === 'allowed', getAll: () => ({ blocked: 'none' }) };
        const result = parseResult(await callSearchTool(createMockClient({ request }), {
            action: 'list_atoms', projectId: 'research', rootIds: [root], atomTypes: ['method'], workstream: '实验',
            verificationStatus: 'source-checked', page: 2, pageSize: 1,
        }, buildDefaultToolConfig().search, permMgr as never));
        expect(result).toMatchObject({ items: [{ id: 'record', rootId: root, alias: '别名', verificationStatus: 'source-checked' }],
            page: 2, pageSize: 1, hasNextPage: false });
    });

    it('向量通道超过总时限时保留混合检索的本地候选', async () => {
        vi.useFakeTimers();
        const hit = { id: '20261101000000-lexical', box: 'allowed', path: '/local.sy', type: 'p', content: '本地候选' };
        try {
            const request = vi.fn(async (endpoint: string) => {
                if (endpoint === '/api/search/semanticSearchBlock') {
                    return new Promise((_, reject) => setTimeout(() => reject(new Error('后到的向量异常')), 9000));
                }
                if (endpoint === '/api/search/fullTextSearchBlock') return { blocks: [hit] };
                return [];
            });
            const permMgr = { reload: async () => {}, canRead: () => true, getAll: () => ({}) };
            const run = callSearchTool(createMockClient({ request }), {
                action: 'knowledge', query: '候选', retrievalMode: 'hybrid', namespaceMode: 'off', includeRelatedDocuments: false,
            }, buildDefaultToolConfig().search, permMgr as never);
            await vi.advanceTimersByTimeAsync(7000);
            expect(parseResult(await run)).toMatchObject({
                data: [{ id: hit.id, retrievalSources: ['keyword'] }],
                partial: true, retrieval: { semantic: 'timeout_degraded', timeoutMs: 7000 },
            });
            await vi.advanceTimersByTimeAsync(2000);
        } finally { vi.useRealTimers(); }
    });

    it('routes semantic search through the native embedding endpoint and permission filter', async () => {
        const request = vi.fn(async (endpoint: string, body: unknown) => {
            expect(endpoint).toBe('/api/search/semanticSearchBlock');
            expect(body).toEqual({
                query: 'knowledge graph',
                paths: ['allowed'],
                types: { heading: true, paragraph: true },
                subTypes: { h2: true },
                page: 2,
                pageSize: 16,
            });
            return {
                blocks: [
                    { id: 'keep', box: 'allowed', rootID: 'doc-1', path: '/doc-1.sy', content: 'relevant' },
                    { id: 'drop', box: 'blocked', rootID: 'doc-2', path: '/doc-2.sy', content: 'secret' },
                ],
                matchedBlockCount: 2,
                matchedRootCount: 2,
                pageCount: 3,
            };
        });
        const client = createMockClient({ request });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: (notebook: string) => notebook !== 'blocked',
            canDelete: () => true,
            get: () => 'rwd',
            getAll: () => ({ allowed: 'rwd', blocked: 'none' }),
        };

        const result = await callSearchTool(client, {
            action: 'semantic',
            query: 'knowledge graph',
            paths: ['allowed'],
            typeShortcodes: ['h', 'p'],
            subTypes: { h2: true },
            page: 2,
            pageSize: 16,
        }, buildDefaultToolConfig().search, permMgr as never);

        const parsed = parseResult(result);
        expect(parsed.data).toHaveLength(1);
        expect(parsed.data[0]).toMatchObject({ id: 'keep' });
        expect(parsed.partial).toBe(true);
        expect(parsed.filteredOutCount).toBe(1);
        expect(parsed.kernelMatchedBlockCount).toBe(2);
        expect(parsed.dataEgress).toBe(true);
    });

    it('validates semantic pagination before calling the kernel', async () => {
        const request = vi.fn();
        const result = await callSearchTool(createMockClient({ request }), {
            action: 'semantic',
            query: 'knowledge',
            pageSize: 129,
        }, buildDefaultToolConfig().search, { canRead: () => true } as never);

        expect(parseResult(result).error.message).toContain('Invalid arguments');
        expect(request).not.toHaveBeenCalled();
    });

    it('filters fulltext search results by notebook permission and preserves plainContent', () => {
        const permMgr = {
            canRead(notebookId: string) {
                return notebookId !== 'blocked';
            },
        };

        const filtered = filterFullTextSearchResultByPermission({
            blocks: [
                { id: '1', box: 'allowed', rootID: 'doc-1', content: '<mark>MCP</mark> note' },
                { id: '2', box: 'blocked', rootID: 'doc-2', content: '<mark>Secret</mark> note' },
            ],
            matchedBlockCount: 2,
            matchedRootCount: 2,
            pageCount: 1,
        }, permMgr as never);

        const normalized = normalizeFullTextSearchResult(filtered, true) as {
            blocks: Array<Record<string, unknown>>;
            matchedBlockCount: number;
            matchedRootCount: number;
            filteredOutBlockCount?: number;
        };

        expect(normalized.blocks).toHaveLength(1);
        expect(normalized.blocks[0].plainContent).toBe('MCP note');
        expect(normalized.matchedBlockCount).toBe(1);
        expect(normalized.matchedRootCount).toBe(1);
        expect(normalized.filteredOutBlockCount).toBe(1);
    });

    it('filters backlink-style result sets by notebook permission', () => {
        const permMgr = {
            canRead(notebookId: string) {
                return notebookId !== 'blocked';
            },
        };

        const filtered = filterBacklinkResultByPermission({
            backlinks: [
                { id: '1', box: 'allowed' },
                { id: '2', box: 'blocked' },
            ],
            backmentions: [
                { id: '3', notebook: 'allowed' },
                { id: '4', notebook: 'blocked' },
            ],
        }, permMgr as never) as {
            backlinks: unknown[];
            backmentions: unknown[];
            filteredOutCount?: number;
            partial?: boolean;
            reason?: string;
        };

        expect(filtered.backlinks).toHaveLength(1);
        expect(filtered.backmentions).toHaveLength(1);
        expect(filtered.filteredOutCount).toBe(2);
        expect(filtered.partial).toBe(true);
        expect(filtered.reason).toBe('permission_filtered');
    });

    it('exposes high-priority search actions in the grouped schema', () => {
        const config = buildDefaultToolConfig();
        const [tool] = listSearchTools(config.search);
        const actionDescription = tool.inputSchema.properties.action.description;
        expect(actionDescription).toContain('search_refs');
        expect(actionDescription).toContain('find_replace');
        expect(actionDescription).not.toContain('search_assets');
        expect(actionDescription).toContain('list_invalid_refs');
        expect(actionDescription).toContain('knowledge');
        expect(actionDescription).toContain('check_anchor');
    });

    it('checks normalized name and alias collisions with scoped disambiguation', async () => {
        const request = vi.fn(async (endpoint: string, body: { stmt?: string }) => {
            expect(endpoint).toBe('/api/query/sql');
            if (body.stmt?.includes('prior_art_anchor_rows')) {
                expect(body.stmt).toContain("scope.value='research'");
                return [
                    { id: 'first', box: 'allowed', anchors: 'breusch1999:moment-redundancy' },
                    { id: 'hidden', box: 'blocked', anchors: 'breusch1999:secret-variant' },
                ];
            }
            if (body.stmt?.includes('FROM blocks')) {
                return [
                    { id: 'name-1', root_id: 'doc-1', box: 'allowed', path: '/doc-1.sy', hpath: '/方法甲', type: 'p', name: 'Textnets-Projection', alias: '', content: '规范方法原子' },
                    { id: 'alias-1', root_id: 'doc-2', box: 'allowed', path: '/doc-2.sy', hpath: '/项目甲', type: 'p', name: 'project-a-network', alias: 'textnets，文本网络', content: '项目上下文原子' },
                    { id: 'hidden', root_id: 'doc-3', box: 'blocked', path: '/doc-3.sy', hpath: '/隐藏', type: 'p', name: '', alias: 'textnets', content: '不可读内容' },
                ];
            }
            if (body.stmt?.includes("name = 'custom-anchor-scope'")) {
                return [
                    { block_id: 'alias-1', value: 'textnets,network-analysis' },
                ];
            }
            throw new Error(`unexpected SQL: ${body.stmt}`);
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canRead: (notebook: string) => notebook !== 'blocked',
            canWrite: () => true,
            canDelete: () => true,
            get: () => 'rwd',
            getAll: () => ({ allowed: 'rwd', blocked: 'none' }),
        };

        const result = await callSearchTool(createMockClient({ request }), {
            action: 'check_anchor',
            candidates: [' TEXTNETS ', 'Textnets-Projection'],
            candidateKind: 'alias',
            activeScopes: ['textnets'],
        }, buildDefaultToolConfig().search, permMgr as never);
        const parsed = parseResult(result);

        expect(parsed.checks).toMatchObject([
            {
                candidate: 'textnets',
                status: 'resolved_by_scope',
                resolvedTargetId: 'alias-1',
                targetCount: 1,
            },
            {
                candidate: 'textnets-projection',
                status: 'collision_requires_adjudication',
                targetCount: 1,
            },
        ]);
        expect(parsed.permissionFilteredCount).toBe(1);
        expect(parsed.partial).toBe(true);
        expect(parsed.checks[0].returnedTargetCount).toBe(1);
        expect(parsed.checks[0].targets[0].scopes).toEqual(['textnets', 'network-analysis']);
        const priorArt = parseResult(await callSearchTool(createMockClient({ request }), {
            action: 'check_anchor', candidateKind: 'prior_art', projectId: 'research', candidates: ['breusch1999:moment-conditions'],
        }, buildDefaultToolConfig().search, permMgr as never));
        expect(priorArt.priorArtAnchorVariants).toEqual([{ prefix: 'breusch1999', existingAnchors: ['breusch1999:moment-redundancy'] }]);
    });

    it('explains the required check_anchor shape when a retrieval-style query is passed', async () => {
        const request = vi.fn();
        const result = await callSearchTool(createMockClient({ request }), {
            action: 'check_anchor',
            query: '水论文',
        }, buildDefaultToolConfig().search, { canRead: () => true } as never);
        const parsed = parseResult(result);

        expect(result.isError).toBe(true);
        expect(parsed.error.type).toBe('validation_error');
        expect(parsed.error.message).toContain('Invalid arguments');
        expect(parsed.error.hint).toContain('candidates=["词元"]');
        expect(parsed.error.hint).toContain('candidateKind="name"|"alias"');
        expect(parsed.error.hint).toContain('检查命名碰撞');
        expect(request).not.toHaveBeenCalled();
    });

    it('bounds anchor audit inputs and target details without hiding the full match count', async () => {
        const rows = Array.from({ length: 12 }, (_, index) => ({
            id: `alias-${index}`,
            root_id: `doc-${index}`,
            box: 'allowed',
            path: `/doc-${index}.sy`,
            hpath: `/候选${index}`,
            type: 'p',
            name: '',
            alias: 'shared-token',
            content: `候选正文 ${index}`,
        }));
        const request = vi.fn(async (endpoint: string, body: { stmt?: string }) => {
            expect(endpoint).toBe('/api/query/sql');
            if (body.stmt?.includes('FROM blocks')) return rows;
            if (body.stmt?.includes("name = 'custom-anchor-scope'")) return [];
            throw new Error(`unexpected SQL: ${body.stmt}`);
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canRead: () => true,
            canWrite: () => true,
            canDelete: () => true,
            get: () => 'rwd',
            getAll: () => ({ allowed: 'rwd' }),
        };

        const result = await callSearchTool(createMockClient({ request }), {
            action: 'check_anchor',
            candidates: ['shared-token'],
            candidateKind: 'alias',
        }, buildDefaultToolConfig().search, permMgr as never);
        const parsed = parseResult(result);

        expect(parsed.checks[0]).toMatchObject({
            targetCount: 12,
            returnedTargetCount: 10,
            targetsTruncated: true,
        });
        expect(parsed.checks[0].targets).toHaveLength(10);
    });

    it('collapses semantic reference hits into named knowledge atoms and attaches related documents', async () => {
        const client = createMockClient({
            request: async (endpoint: string, body: any) => {
                if (endpoint === '/api/search/semanticSearchBlock') {
                    expect(body).toMatchObject({
                        query: 'textnets 投影权重怎么算',
                        page: 1,
                        pageSize: 12,
                    });
                    return {
                        blocks: [
                            { id: '20260814100000-plain01', box: 'allowed', path: '/doc.sy', rootID: '20260814100000-plainrt', hPath: '/Plain', type: 'p', content: 'unnamed but highest-ranked result' },
                            { id: '20260814100000-ref0001', box: 'allowed', path: '/doc.sy', rootID: '20260814100000-hub0001', hPath: '/Hub', type: 'p', content: '((atom))' },
                            { id: '20260814100000-ref0002', box: 'allowed', path: '/doc.sy', rootID: '20260814100000-hub0001', hPath: '/Hub', type: 'i', content: '- ((atom))' },
                            { id: '20260814100000-atom001', box: 'allowed', path: '/doc.sy', rootID: '20260814100000-wiki001', hPath: '/Wiki', type: 'p', content: '投影权重正文' },
                            { id: '20260814100000-noise01', box: 'allowed', path: '/doc.sy', rootID: '20260814100000-noised1', hPath: '/Noise', type: 'h', content: '相关标题' },
                        ],
                        matchedBlockCount: 5,
                        matchedRootCount: 4,
                        pageCount: 1,
                    };
                }
                if (endpoint === '/api/query/sql') {
                    const stmt = String(body.stmt);
                    if (stmt.includes('namespace_probe')) return [];
                    if (stmt.includes('SELECT block_id, def_block_id FROM refs WHERE block_id IN')) {
                        return [
                            { id: '20260814100000-plain01', root_id: '20260814100000-plainrt', box: 'allowed', hpath: '/Plain', type: 'p', name: '', alias: '', content: 'unnamed but highest-ranked result', markdown: 'unnamed but highest-ranked result' },
                            { block_id: '20260814100000-ref0001', def_block_id: '20260814100000-atom001' },
                            { block_id: '20260814100000-ref0002', def_block_id: '20260814100000-atom001' },
                        ];
                    }
                    if (stmt.includes('FROM blocks') && stmt.includes('WHERE id IN')) {
                        return [
                            { id: '20260814100000-ref0001', root_id: '20260814100000-hub0001', box: 'allowed', hpath: '/Hub', type: 'p', name: '', alias: '', content: '((atom))', markdown: '((atom))' },
                            { id: '20260814100000-ref0002', root_id: '20260814100000-hub0001', box: 'allowed', hpath: '/Hub', type: 'i', name: '', alias: '', content: '- ((atom))', markdown: '- ((atom))' },
                            { id: '20260814100000-atom001', root_id: '20260814100000-wiki001', box: 'allowed', hpath: '/Wiki', type: 'p', name: 'textnets-projection-weighting', alias: 'textnets投影权重', content: '投影权重正文', markdown: '投影权重正文' },
                            { id: '20260814100000-noise01', root_id: '20260814100000-noised1', box: 'allowed', hpath: '/Noise', type: 'h', name: '', alias: '', content: '相关标题', markdown: '## 相关标题' },
                        ];
                    }
                    if (stmt.includes('source_root_id')) {
                        return [
                            { target_id: '20260814100000-atom001', source_root_id: '20260814100000-proj001', box: 'allowed', source_hpath: '/Projects/Example', source_title: 'Example Project' },
                        ];
                    }
                }
                if (endpoint === '/api/notebook/lsNotebooks') {
                    return { notebooks: [{ id: 'allowed', name: 'Work', icon: '', sort: 0, closed: false }] };
                }
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            },
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: (_id: string) => true,
            canDelete: () => true,
            get: () => 'rwd',
            getAll: () => ({}),
        };

        const result = await callSearchTool(client, {
            action: 'knowledge',
            query: 'textnets 投影权重怎么算',
            pageSize: 10,
            candidateSize: 12,
        }, buildDefaultToolConfig().search, permMgr as never);

        const parsed = parseResult(result);
        expect(parsed.data).toHaveLength(3);
        expect(parsed.data[0]).toMatchObject({
            id: '20260814100000-atom001',
            name: 'textnets-projection-weighting',
            semanticRank: 2,
            deduplicatedRank: 1,
            collapsedReferenceCount: 2,
            sourceResultIds: [
                '20260814100000-ref0001',
                '20260814100000-ref0002',
                '20260814100000-atom001',
            ],
            relatedDocuments: [{
                id: '20260814100000-proj001',
                hpath: '/Projects/Example',
                title: 'Example Project',
            }],
        });
        expect(parsed.data[1]).toMatchObject({
            id: '20260814100000-plain01',
            deduplicatedRank: 2,
        });
        expect(parsed.data[2]).toMatchObject({
            id: '20260814100000-noise01',
            deduplicatedRank: 3,
        });
        expect(parsed.semanticCandidateCount).toBe(5);
        expect(parsed.deduplicatedCount).toBe(3);
        expect(parsed.dataEgress).toBe(true);
        expect(parsed.externalCost).toBe(true);

        // 同一知识治理主路径继续验证混合召回、上下文和可选精排。
        const originalRequest = client.request;
        client.request = async (endpoint: string, body: any) => {
            if (endpoint === '/api/system/getConf') return { conf: { ai: { decision: {
                enabled: true, provider: 'typesafe', profiles: { typesafe: {
                    apiKey: 'test-decision-credential', name: 'jev-1.14.0', endpoint: 'https://api.typesafe.ai/v1/systemone',
                } },
            } } } };
            if (endpoint === '/api/search/fullTextSearchBlock') {
                expect(body.paths).toEqual(['allowed/doc.sy']);
                return { blocks: [
                { id: '20260814100000-noise01', box: 'allowed', path: '/doc.sy', content: '关键词候选' },
                { id: '20260814100000-private', box: 'restricted', content: '禁止外发的文本' },
            ] }; }
            if (endpoint === '/api/query/sql' && body.stmt.includes('AS before_id')) return [
                { id: '20260814100000-atom001', root_id: '20260814100000-wiki001', box: 'allowed', before_id: '20260814100000-ref0001' },
            ];
            if (endpoint === '/api/query/sql' && body.stmt.startsWith('SELECT id, box FROM blocks')) return [
                { id: '20260814100000-plain01', box: 'allowed' },
                { id: '20260814100000-atom001', box: 'allowed' },
                { id: '20260814100000-noise01', box: 'allowed' },
            ];
            return originalRequest(endpoint, body);
        };
        permMgr.canRead = (id: string) => id !== 'restricted';
        const modelCall = vi.fn(async (_url: unknown, init: any) => {
            const body = JSON.parse(init.body);
            expect(init.body).not.toContain('禁止外发');
            expect(init.body).not.toContain('test-decision-credential');
            return { ok: true, json: async () => ({ model: 'jev-1.14.0', answers: Object.fromEntries(
                body.state.candidates.map((item: any) => [item.id, { noul: item.blockId === '20260814100000-atom001' ? 0.95 : 0.2 }]),
            ) }) };
        });
        vi.stubGlobal('fetch', modelCall);
        try {
            const args = { action: 'knowledge', query: 'textnets 投影权重怎么算', candidateSize: 12,
                retrievalMode: 'hybrid', includeContext: true, rerank: true, paths: ['/doc.sy'], notebooks: ['allowed'] };
            const hybrid = parseResult(await callSearchTool(client, args, buildDefaultToolConfig().search, permMgr as never));
            expect(hybrid.retrievalMode).toBe('hybrid');
            expect(hybrid.candidateCounts).toEqual({ recalledBlocks: 5, namespaceSeeds: 0, resolvedTargets: 3,
                beforeDeduplication: 3, afterDeduplication: 3 });
            expect(hybrid.deduplicatedCount).toBe(hybrid.candidateCounts.afterDeduplication);
            expect(hybrid.data[0]).toMatchObject({ id: '20260814100000-atom001', decisionScore: 0.95 });
            expect(hybrid.data.find((item: any) => item.id === '20260814100000-noise01').retrievalSources).toEqual(['semantic', 'keyword']);
            expect(hybrid.data.find((item: any) => item.id === '20260814100000-atom001').context.before.id).toBe('20260814100000-ref0001');
            expect(hybrid.rerank).toMatchObject({ status: 'applied', rankedCount: 3 });
            expect(modelCall).toHaveBeenCalledTimes(1);
            modelCall.mockRejectedValueOnce(new Error('模型不可用'));
            const degraded = parseResult(await callSearchTool(client, args, buildDefaultToolConfig().search, permMgr as never));
            expect(degraded.rerank).toMatchObject({ status: 'fallback', reason: 'provider_error' });
            expect(degraded.data[0].id).toBe('20260814100000-noise01');
        } finally { vi.unstubAllGlobals(); }

    });

    it('精确别名直接返回信任信息及可读的一跳关系，无语义外发', async () => {
        const anchor = '20260819072537-zn6fxkd';
        const incoming = { relation_id: '20260819072537-edge001', relation_box: 'allowed', kind: 'supports',
            from_id: '20260819072537-atom001', from_box: 'allowed', from_type: 'evidence',
            to_id: anchor, to_box: 'allowed', to_type: 'summary' };
        const outgoing = { relation_id: '20260819072537-edge002', relation_box: 'allowed', kind: 'part-of',
            from_id: anchor, from_box: 'allowed', from_type: 'summary',
            to_id: '20260819072537-atom002', to_box: 'allowed', to_type: 'summary' };
        const historical = { ...outgoing, relation_id: '20260819072537-edge004', kind: 'historical-compatibility', to_type: 'recipe' };
        const successor = { ...incoming, relation_id: '20260819072537-edge005', from_type: 'summary' };
        const request = vi.fn(async (endpoint: string, body: any) => {
            if (endpoint === '/api/query/sql') {
                const stmt = String(body.stmt);
                if (stmt.includes('namespace_probe')) {
                    return [{
                        id: '20260819072537-zn6fxkd',
                        root_id: '20260819072537-zn6fxkd',
                        box: 'allowed',
                        path: '/project/hub.sy',
                        hpath: '/Projects/Water/00 Hub',
                        type: 'd',
                        name: 'water-commodification-hub',
                        alias: '水商品化项目知识中枢,水论文,投稿水论文',
                        content: '项目入口',
                        updated: '20260821015117',
                    }];
                }
                if (stmt.includes('namespace_trust_metadata')) {
                    return [
                        { block_id: '20260819072537-zn6fxkd', name: 'custom-verification-status', value: 'verified' },
                        { block_id: '20260819072537-zn6fxkd', name: 'custom-source-checked', value: '2026-08-21' },
                        { block_id: '20260819072537-zn6fxkd', name: 'custom-source-url', value: 'https://example.org/doc?token=SECRET12345678' },
                    ];
                }
                if (stmt.includes("kind.value='supersedes'")) return [successor,
                    { ...successor, from_box: 'denied', from_id: '20260819072537-private' }, incoming];
                if (stmt.includes('AS from_type')) {
                    return [incoming, outgoing, historical,
                        { ...incoming, relation_id: '20260819072537-edge003', from_id: '20260819072537-private', from_box: 'denied' }];
                }
                if (stmt.includes('AS target_box')) return [{ relation_box: 'allowed', target_box: 'allowed' }];
            }
            if (endpoint === '/api/notebook/lsNotebooks') return { notebooks: [] };
            throw new Error(`Unexpected endpoint: ${endpoint}`);
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: (box: string) => box !== 'denied',
            canDelete: () => true,
            get: () => 'rwd',
            getAll: () => ({ allowed: 'rwd', denied: 'none' }),
        };

        const result = await callSearchTool(createMockClient({ request }), {
            action: 'knowledge',
            query: '水论文',
            includeRelations: true,
        }, buildDefaultToolConfig().search, permMgr as never);
        const parsed = parseResult(result);

        expect(parsed.retrievalMode).toBe('namespace_exact');
        expect(parsed.dataEgress).toBe(false);
        expect(parsed.externalCost).toBe(false);
        expect(parsed.matchedAnchor).toMatchObject({ token: '水论文', kind: 'alias', status: 'unique' });
        expect(parsed.data).toHaveLength(1);
        expect(parsed.data[0]).toMatchObject({
            id: '20260819072537-zn6fxkd',
            name: 'water-commodification-hub',
            updated: '20260821015117',
            verificationStatus: 'verified',
            sourceMetadata: {
                'custom-source-checked': '2026-08-21',
            },
        });
        expect(parsed.data[0].sourceMetadata['custom-source-url']).not.toContain('SECRET12345678');
        expect(parsed.knowledgeRelations).toEqual({ edges: [
            { relationBlockId: incoming.relation_id, kind: 'supports', fromId: incoming.from_id, toId: anchor },
            { relationBlockId: outgoing.relation_id, kind: 'part-of', fromId: anchor, toId: outgoing.to_id },
            { relationBlockId: historical.relation_id, kind: 'historical-compatibility', fromId: anchor, toId: historical.to_id },
        ], hasMore: false, hasUnresolvedLegacy: true });
        expect(await readKnowledgeSupersessions(createMockClient({ request }), permMgr as never, [anchor])).toEqual({
            byBlockId: { [anchor]: [{ blockId: successor.from_id, relationBlockId: successor.relation_id }] }, hasMore: false,
        });
        expect(request.mock.calls.some(([endpoint]) => endpoint === '/api/search/semanticSearchBlock')).toBe(false);
    });

    it('returns exact alias ambiguity without silently selecting or calling semantic search', async () => {
        const request = vi.fn(async (endpoint: string, body: any) => {
            if (endpoint === '/api/query/sql' && String(body.stmt).includes('namespace_probe')) {
                return [
                    { id: 'a', root_id: 'doc-a', box: 'allowed', path: '/a.sy', hpath: '/A', type: 'p', name: 'a', alias: '共享词', content: 'A', updated: '20260821000000' },
                    { id: 'b', root_id: 'doc-b', box: 'allowed', path: '/b.sy', hpath: '/B', type: 'p', name: 'b', alias: '共享词', content: 'B', updated: '20260821000001' },
                ];
            }
            if (endpoint === '/api/query/sql' && String(body.stmt).includes('namespace_scope_metadata')) return [];
            if (endpoint === '/api/query/sql' && String(body.stmt).includes('namespace_trust_metadata')) return [];
            if (endpoint === '/api/notebook/lsNotebooks') return { notebooks: [] };
            throw new Error(`Unexpected endpoint: ${endpoint}`);
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: () => true,
            canDelete: () => true,
            get: () => 'rwd',
            getAll: () => ({ allowed: 'rwd' }),
        };

        const result = await callSearchTool(createMockClient({ request }), {
            action: 'knowledge',
            query: '共享词',
        }, buildDefaultToolConfig().search, permMgr as never);
        const parsed = parseResult(result);

        expect(parsed.retrievalMode).toBe('namespace_ambiguous');
        expect(parsed.resolutionStatus).toBe('ambiguity_requires_context');
        expect(parsed.data).toHaveLength(2);
        expect(parsed.dataEgress).toBe(false);
        expect(parsed.externalCost).toBe(false);
        expect(request.mock.calls.some(([endpoint]) => endpoint === '/api/search/semanticSearchBlock')).toBe(false);
    });

    it('fails closed when the namespace safety limit prevents proving exact-anchor uniqueness', async () => {
        const request = vi.fn(async (endpoint: string, body: any) => {
            if (endpoint === '/api/query/sql') {
                const stmt = String(body.stmt);
                if (stmt.includes('namespace_probe')) {
                    return [
                        { id: 'target', root_id: 'target', box: 'allowed', path: '/target.sy', hpath: '/Target', type: 'd', name: 'target', alias: '受限扫描词', content: 'Target' },
                        ...Array.from({ length: 9_999 }, (_, index) => ({
                            id: `filler-${index}`,
                            root_id: `filler-${index}`,
                            box: 'allowed',
                            path: `/filler-${index}.sy`,
                            hpath: `/Filler/${index}`,
                            type: 'd',
                            name: `filler-${index}`,
                            alias: '',
                            content: '',
                        })),
                    ];
                }
                if (stmt.includes('namespace_trust_metadata')) return [];
            }
            if (endpoint === '/api/notebook/lsNotebooks') return { notebooks: [] };
            throw new Error(`Unexpected endpoint: ${endpoint}`);
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: () => true,
            canDelete: () => true,
            get: () => 'rwd',
            getAll: () => ({ allowed: 'rwd' }),
        };

        const result = await callSearchTool(createMockClient({ request }), {
            action: 'knowledge',
            query: '受限扫描词',
        }, buildDefaultToolConfig().search, permMgr as never);
        const parsed = parseResult(result);

        expect(parsed.retrievalMode).toBe('namespace_ambiguous');
        expect(parsed.resolutionStatus).toBe('scan_incomplete_requires_retry');
        expect(parsed.namespaceScanComplete).toBe(false);
        expect(parsed.data).toHaveLength(1);
        expect(request.mock.calls.some(([endpoint]) => endpoint === '/api/search/semanticSearchBlock')).toBe(false);
    });

    it('uses an active scope to resolve an exact multi-match alias deterministically', async () => {
        const request = vi.fn(async (endpoint: string, body: any) => {
            if (endpoint === '/api/query/sql') {
                const stmt = String(body.stmt);
                if (stmt.includes('namespace_probe')) {
                    return [
                        { id: 'a', root_id: 'doc-a', box: 'allowed', path: '/a.sy', hpath: '/A', type: 'p', name: 'a', alias: '共享词', content: 'A', updated: '20260821000000' },
                        { id: 'b', root_id: 'doc-b', box: 'allowed', path: '/b.sy', hpath: '/B', type: 'p', name: 'b', alias: '共享词', content: 'B', updated: '20260821000001' },
                    ];
                }
                if (stmt.includes('namespace_scope_metadata')) {
                    return [
                        { block_id: 'a', value: 'topic-a' },
                        { block_id: 'b', value: 'topic-b' },
                    ];
                }
                if (stmt.includes('namespace_trust_metadata')) return [];
            }
            if (endpoint === '/api/notebook/lsNotebooks') return { notebooks: [] };
            throw new Error(`Unexpected endpoint: ${endpoint}`);
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: () => true,
            canDelete: () => true,
            get: () => 'rwd',
            getAll: () => ({ allowed: 'rwd' }),
        };

        const result = await callSearchTool(createMockClient({ request }), {
            action: 'knowledge',
            query: '共享词',
            activeScopes: ['topic-b'],
        }, buildDefaultToolConfig().search, permMgr as never);
        const parsed = parseResult(result);

        expect(parsed.retrievalMode).toBe('namespace_exact');
        expect(parsed.matchedAnchor).toMatchObject({ token: '共享词', kind: 'alias', status: 'resolved_by_scope' });
        expect(parsed.data).toHaveLength(1);
        expect(parsed.data[0].id).toBe('b');
    });

    it('keeps a contained anchor as an auditable seed while continuing semantic discovery', async () => {
        let emptyRecall = false;
        const request = vi.fn(async (endpoint: string, body: any) => {
            if (endpoint === '/api/query/sql') {
                const stmt = String(body.stmt);
                if (stmt.includes('namespace_probe')) {
                    return [{
                        id: 'hub', root_id: 'hub', box: 'allowed', path: '/project/hub.sy', hpath: '/Project/Hub',
                        type: 'd', name: 'water-hub', alias: '水论文', content: '项目入口', updated: '20260821000000',
                    }, {
                        id: 'risk', root_id: 'risk-doc', box: 'allowed', path: '/project/risk.sy', hpath: '/Project/Risk',
                        type: 'p', name: 'water-panel-risk', alias: '家庭面板风险', content: '风险正文', updated: '20260821000001',
                    }];
                }
                if (stmt.includes('namespace_trust_metadata')) return [];
                if (stmt.includes('SELECT block_id, def_block_id FROM refs')) return [];
                if (stmt.includes('FROM blocks') && stmt.includes('WHERE id IN')) {
                    return [{
                        id: 'risk', root_id: 'risk-doc', box: 'allowed', path: '/project/risk.sy', hpath: '/Project/Risk',
                        type: 'p', name: 'water-panel-risk', alias: '家庭面板风险', content: '风险正文', updated: '20260821000001',
                    }];
                }
                if (stmt.includes('source_root_id')) return [];
            }
            if (endpoint === '/api/search/semanticSearchBlock') {
                return {
                    blocks: emptyRecall ? [] : [{ id: 'risk', box: 'allowed', rootID: 'risk-doc', hPath: '/Project/Risk', type: 'p', content: '风险正文' }],
                    matchedBlockCount: 1, matchedRootCount: 1, pageCount: 1,
                };
            }
            if (endpoint === '/api/notebook/lsNotebooks') return { notebooks: [] };
            throw new Error(`Unexpected endpoint: ${endpoint}`);
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: () => true,
            canDelete: () => true,
            get: () => 'rwd',
            getAll: () => ({ allowed: 'rwd' }),
        };

        const result = await callSearchTool(createMockClient({ request }), {
            action: 'knowledge',
            query: '请分析水论文的家庭面板风险',
        }, buildDefaultToolConfig().search, permMgr as never);
        const parsed = parseResult(result);

        expect(parsed.retrievalMode).toBe('namespace_seeded_semantic');
        expect(parsed.namespaceSeeds).toEqual(expect.arrayContaining([{ id: 'hub', token: '水论文', kind: 'alias' }]));
        expect(parsed.data.map((item: any) => item.id)).toEqual(['risk', 'hub']);
        expect(parsed.candidateCounts).toEqual({ recalledBlocks: 1, namespaceSeeds: 2, resolvedTargets: 1,
            beforeDeduplication: 3, afterDeduplication: 2 });
        expect(parsed.deduplicatedCount).toBe(2);
        expect(parsed.truncated).toBe(false);
        expect(parsed.dataEgress).toBe(true);
        expect(parsed.externalCost).toBe(true);

        emptyRecall = true;
        const empty = parseResult(await callSearchTool(createMockClient({ request }), {
            action: 'knowledge', query: '请分析水论文的家庭面板风险', retrievalMode: 'semantic', pageSize: 1,
        }, buildDefaultToolConfig().search, permMgr as never));
        expect(empty.candidateCounts).toEqual({ recalledBlocks: 0, namespaceSeeds: 2, resolvedTargets: 0,
            beforeDeduplication: 2, afterDeduplication: 2 });
        expect(empty).toMatchObject({ deduplicatedCount: 2, showing: 1, truncated: true });
    });

    it('filters restricted semantic candidates before knowledge expansion', async () => {
        const request = vi.fn(async (endpoint: string) => {
            if (endpoint === '/api/search/semanticSearchBlock') {
                return {
                    blocks: [
                        { id: '20260814100000-keep001', box: 'allowed', rootID: '20260814100000-doc0001', hPath: '/Allowed', type: 'p', content: 'allowed' },
                        { id: '20260814100000-drop001', box: 'blocked', rootID: '20260814100000-doc0002', hPath: '/Blocked', type: 'p', content: 'blocked' },
                    ],
                    matchedBlockCount: 2,
                    matchedRootCount: 2,
                    pageCount: 1,
                };
            }
            if (endpoint === '/api/query/sql') return [];
            if (endpoint === '/api/notebook/lsNotebooks') return { notebooks: [] };
            throw new Error(`Unexpected endpoint: ${endpoint}`);
        });
        const client = createMockClient({ request });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: (id: string) => id !== 'blocked',
            canDelete: () => true,
            get: () => 'rwd',
            getAll: () => ({ allowed: 'rwd', blocked: 'none' }),
        };

        const result = await callSearchTool(client, {
            action: 'knowledge',
            query: 'allowed query',
        }, buildDefaultToolConfig().search, permMgr as never);

        const parsed = parseResult(result);
        expect(parsed.permissionFilteredCount).toBe(1);
        expect(JSON.stringify(parsed)).not.toContain('drop001');
        const sqlCalls = request.mock.calls.filter(([endpoint]) => endpoint === '/api/query/sql');
        expect(JSON.stringify(sqlCalls)).not.toContain('drop001');
    });

    it('does not reveal a restricted target ID reached from a readable semantic reference', async () => {
        const request = vi.fn(async (endpoint: string, body: any) => {
            if (endpoint === '/api/search/semanticSearchBlock') {
                return {
                    blocks: [{
                        id: '20260814100000-refkeep', box: 'allowed', rootID: '20260814100000-doc0001',
                        hPath: '/Allowed', type: 'p', content: '((restricted target))',
                    }],
                    matchedBlockCount: 1,
                    matchedRootCount: 1,
                    pageCount: 1,
                };
            }
            if (endpoint === '/api/query/sql') {
                const stmt = String(body.stmt);
                if (stmt.includes('SELECT block_id, def_block_id FROM refs WHERE block_id IN')) {
                    return [{ block_id: '20260814100000-refkeep', def_block_id: '20260814100000-secret1' }];
                }
                if (stmt.includes('FROM blocks') && stmt.includes('WHERE id IN')) {
                    return [
                        { id: '20260814100000-refkeep', root_id: '20260814100000-doc0001', box: 'allowed', hpath: '/Allowed', type: 'p', name: '', content: '((restricted target))' },
                        { id: '20260814100000-secret1', root_id: '20260814100000-doc0002', box: 'blocked', hpath: '/Blocked', type: 'p', name: 'secret-atom', content: 'secret' },
                    ];
                }
                return [];
            }
            if (endpoint === '/api/notebook/lsNotebooks') return { notebooks: [] };
            throw new Error(`Unexpected endpoint: ${endpoint}`);
        });
        const client = createMockClient({ request });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: (id: string) => id !== 'blocked',
            canDelete: () => true,
            get: () => 'rwd',
            getAll: () => ({ allowed: 'rwd', blocked: 'none' }),
        };

        const result = await callSearchTool(client, {
            action: 'knowledge',
            query: 'readable reference',
        }, buildDefaultToolConfig().search, permMgr as never);

        const parsed = parseResult(result);
        expect(parsed.data).toEqual([]);
        expect(JSON.stringify(parsed)).not.toContain('secret1');
        expect(JSON.stringify(parsed)).not.toContain('secret-atom');
    });

    it('publishes fulltext types as a boolean object map', () => {
        const config = buildDefaultToolConfig();
        const [tool] = listSearchTools(config.search);
        const typesSchema = tool.inputSchema.properties.types;
        const fulltextSchema = tool.inputSchema['x-sisyphus-actionSchemas']
            .find((schema: any) => schema.properties?.action?.const === 'fulltext');

        expect(typesSchema).toMatchObject({
            type: 'object',
            additionalProperties: { type: 'boolean' },
        });
        expect(typesSchema.propertyNames).toBeUndefined();
        expect(fulltextSchema.properties.types).toMatchObject({
            type: 'object',
            additionalProperties: { type: 'boolean' },
        });
        expect(fulltextSchema.properties.types.propertyNames).toBeUndefined();
    });

    it('accepts fulltext types shortcodes as an object and expands them before calling SiYuan', async () => {
        const client = createMockClient({
            request: async (endpoint: string, body: unknown) => {
                expect(endpoint).toBe('/api/search/fullTextSearchBlock');
                expect(body).toMatchObject({
                    query: 'needle',
                    types: {
                        heading: true,
                        paragraph: true,
                    },
                });
                return {
                    blocks: [],
                    matchedBlockCount: 0,
                    matchedRootCount: 0,
                    pageCount: 1,
                };
            },
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: () => true,
            canDelete: () => true,
            get: () => 'rwd',
        };

        const result = await callSearchTool(client, {
            action: 'fulltext',
            query: 'needle',
            types: { h: true, p: true },
        }, buildDefaultToolConfig().search, permMgr as never);

        const parsed = parseResult(result);
        expect(parsed.data).toEqual([]);
        expect(parsed.total).toBe(0);
    });

    it('maps search_refs keyword alias to k while still requiring id', async () => {
        const client = createMockClient({
            request: async (endpoint: string, body: unknown) => {
                if (endpoint === '/api/query/sql') {
                    return [{
                        id: 'target-block',
                        root_id: 'doc-1',
                        box: 'nb-1',
                        path: '/doc-1.sy',
                        hpath: '/Doc',
                        type: 'p',
                    }];
                }
                expect(endpoint).toBe('/api/search/searchRefBlock');
                expect(body).toMatchObject({ id: 'target-block', k: 'needle' });
                return { blocks: [] };
            },
        });
        const permMgr = {
            reload: async () => undefined,
            canWrite: () => true,
            canRead: () => true,
            canDelete: () => true,
            get: () => 'rwd',
        };

        const result = await callSearchTool(client, {
            action: 'search_refs',
            id: 'target-block',
            keyword: 'needle',
        }, buildDefaultToolConfig().search, permMgr as never);

        expect(result.isError).toBeUndefined();
    });

    it('adds notebookName to fulltext search blocks when the notebook can be resolved', async () => {
        const client = createMockClient({
            request: async (endpoint: string) => {
                if (endpoint === '/api/notebook/lsNotebooks') {
                    return { notebooks: [{ id: 'nb-1', name: 'Technical Notes', icon: '', sort: 0, closed: false }] };
                }
                if (endpoint === '/api/search/fullTextSearchBlock') {
                    return {
                        blocks: [{ id: 'block-1', box: 'nb-1', hPath: '/Docker/Install', content: 'Docker install' }],
                        matchedBlockCount: 1,
                        matchedRootCount: 1,
                        pageCount: 1,
                    };
                }
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            },
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: () => true,
            canDelete: () => true,
            get: () => 'rwd',
        };

        const result = await callSearchTool(client, {
            action: 'fulltext',
            query: 'Docker',
        }, buildDefaultToolConfig().search, permMgr as never);

        const parsed = parseResult(result);
        expect(parsed.data[0]).toMatchObject({
            id: 'block-1',
            box: 'nb-1',
            notebookName: 'Technical Notes',
        });
    });

    it('accepts semantic aliases for fulltext and returns AI-friendly metadata', async () => {
        const client = createMockClient({
            request: async (endpoint: string, body: unknown) => {
                if (endpoint === '/api/notebook/lsNotebooks') {
                    return { notebooks: [{ id: 'allowed', name: 'Allowed Notebook', icon: '', sort: 0, closed: false }] };
                }
                if (endpoint === '/api/query/sql') {
                    expect(body).toMatchObject({
                        stmt: "SELECT id, root_id, box, path, hpath, content, type FROM blocks WHERE id = 'doc-1' LIMIT 1",
                    });
                    return [{
                        id: 'doc-1',
                        root_id: 'doc-1',
                        box: 'allowed',
                        path: '/doc-1.sy',
                        hpath: '/Doc 1',
                        content: 'Doc 1',
                        type: 'd',
                    }];
                }
                expect(endpoint).toBe('/api/search/fullTextSearchBlock');
                expect(body).toMatchObject({
                    query: 'child',
                    method: 3,
                    orderBy: 4,
                    page: 1,
                    pageSize: 90,
                });
                return {
                    blocks: [
                        {
                            id: 'keep',
                            box: 'allowed',
                            rootID: 'doc-1',
                            parent_id: 'doc-1',
                            path: '/doc-1.sy',
                            content: 'before <mark>child</mark> after',
                            markdown: 'before child after',
                        },
                        {
                            id: 'drop',
                            box: 'allowed',
                            rootID: 'doc-2',
                            parent_id: 'doc-2',
                            path: '/doc-2.sy',
                            content: '<mark>child</mark> elsewhere',
                            markdown: 'child elsewhere',
                        },
                    ],
                    matchedBlockCount: 25,
                    matchedRootCount: 2,
                    pageCount: 3,
                };
            },
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: () => true,
            canDelete: () => true,
            get: () => 'rwd',
        };

        const result = await callSearchTool(client, {
            action: 'fulltext',
            query: 'child',
            methodName: 'regex',
            sortBy: 'date',
            parentId: 'doc-1',
            page: 1,
            pageSize: 30,
        }, buildDefaultToolConfig().search, permMgr as never);

        const parsed = parseResult(result);
        expect(parsed.data).toHaveLength(1);
        expect(parsed.data[0].plainContent).toBe('before child after');
        expect(parsed.data[0].excerpt).toContain('before child after');
        expect(parsed.data[0].path).toBe('/doc-1.sy');
        expect(parsed.total).toBe(1);
        expect(parsed.pageCount).toBe(1);
        expect(parsed.returnedTotal).toBe(1);
        expect(parsed.kernelMatchedBlockCount).toBe(25);
        expect(parsed.kernelPageCount).toBe(3);
        expect(parsed.kernelHasNextPage).toBe(true);
        expect(parsed.paginationMode).toBe('post_filtered_window');
        expect(parsed.resolvedArgs).toEqual({
            query: 'child',
            method: 3,
            methodName: 'regex',
            orderBy: 4,
            sortBy: 'updated_desc',
        });
    });

    it('accepts sql/query aliases and reports truncation metadata', async () => {
        const stmt = "SELECT b.id, b.root_id, b.name, b.content, a.value AS atom_type FROM blocks b JOIN attributes a ON a.block_id=b.id AND a.name='custom-atom-type' LIMIT 60";
        const rows = Array.from({ length: 60 }, (_, index) => ({
            id: `row-${index + 1}`,
            root_id: 'root',
            name: `名称 ${index + 1}`,
            atom_type: 'method',
            content: '显式选择的正文',
        }));
        const client = createMockClient({
            requestReadEnvelope: async (endpoint: string, body: unknown) => {
                expect(endpoint).toBe('/api/query/sql');
                expect(body).toMatchObject({ stmt });
                return { code: 0, msg: '', data: rows, limit: 64, truncated: true };
            },
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: () => true,
            canDelete: () => true,
            get: () => 'rwd',
            getAll: () => ({}),
        };

        const result = await callSearchTool(client, {
            action: 'query_sql',
            sql: stmt,
            maxRows: 50,
        }, buildDefaultToolConfig().search, permMgr as never);

        const parsed = parseResult(result);
        expect(parsed.data).toHaveLength(50);
        expect(parsed.total).toBe(60);
        expect(parsed.totalRows).toBe(60);
        expect(parsed.showing).toBe(50);
        expect(parsed.truncated).toBe(true);
        expect(parsed.kernelLimit).toBe(64);
        expect(parsed.kernelTruncated).toBe(true);
        expect(parsed.hint).toContain('default limit of 64 rows');
        expect(parsed.resolvedArgs).toEqual({ stmt });
        expect(parsed).not.toHaveProperty('omittedColumns');
        const explicit = parseResult(slimToolResult(result, { category: 'search', action: 'query_sql', sql: stmt }));
        expect(explicit.data[0]).toEqual(rows[0]);
        expect(explicit).not.toHaveProperty('omittedColumns');
        const slimmed = parseResult(slimToolResult(result, { category: 'search', action: 'query_sql', sql: 'SELECT b.* FROM blocks b' }));
        expect(slimmed).toMatchObject({
            omittedColumns: ['root_id', 'name', 'atom_type'],
            recommendedPlaybook: { id: 'kb-health-audit', uri: 'siyuan://playbooks/kb-health-audit' },
            nextCall: { tool: 'search', action: 'list_atoms' },
        });
    });

    it('adds an indexing hint when tag search returns empty for a non-empty keyword', async () => {
        const client = createMockClient({
            request: async (endpoint: string, body: unknown) => {
                expect(endpoint).toBe('/api/search/searchTag');
                expect(body).toMatchObject({ k: 'mcp-test-tag' });
                return { k: 'mcp-test-tag', tags: [] };
            },
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: () => true,
            canDelete: () => true,
            get: () => 'rwd',
        };

        const result = await callTagTool(client, {
            action: 'list',
            keyword: 'mcp-test-tag',
        }, buildDefaultToolConfig().tag, permMgr as never);

        expect(parseResult(result)).toEqual({
            k: 'mcp-test-tag',
            tags: [],
            resolvedArgs: { keyword: 'mcp-test-tag' },
            warning: 'No matching tags were found. If the tag was just created, SiYuan tag indexing may still be catching up; verify the markdown uses #tag# syntax and retry shortly.',
        });
    });

    it('accepts query as an alias for tag search', async () => {
        const client = createMockClient({
            request: async (endpoint: string, body: unknown) => {
                expect(endpoint).toBe('/api/search/searchTag');
                expect(body).toMatchObject({ k: 'mcp-alias' });
                return { k: 'mcp-alias', tags: [{ label: 'mcp-alias', count: 1 }] };
            },
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: () => true,
            canDelete: () => true,
            get: () => 'rwd',
        };

        const result = await callTagTool(client, {
            action: 'list',
            query: 'mcp-alias',
        }, buildDefaultToolConfig().tag, permMgr as never);

        expect(parseResult(result)).toEqual({
            k: 'mcp-alias',
            tags: [{ label: 'mcp-alias', count: 1 }],
            resolvedArgs: {
                keyword: 'mcp-alias',
            },
        });
    });
});

describe('search saved criteria actions', () => {
    it('criteria_list returns workspace saved-search criteria', async () => {
        const request = vi.fn(async (endpoint: string, body: unknown) => {
            expect(endpoint).toBe('/api/storage/getCriteria');
            expect(body).toEqual({});
            return [{ name: 'wiki-docs', k: 'docs', method: 0 }];
        });
        const client = createMockClient({ request });

        const result = await callSearchTool(client, {
            action: 'criteria_list',
        }, buildDefaultToolConfig().search, { canRead: () => true } as never);

        const parsed = parseResult(result);
        expect(parsed.criteria).toEqual([{ name: 'wiki-docs', obj: { k: 'docs', method: 0 } }]);
        expect(parsed.total).toBe(1);
        expect(parsed.truncated).toBe(false);
    });

    it('criteria_save forwards the opaque criterion object to setCriterion', async () => {
        const request = vi.fn(async (endpoint: string, body: unknown) => {
            expect(endpoint).toBe('/api/storage/setCriterion');
            expect(body).toEqual({ criterion: { name: 'wiki-docs', k: 'docs' } });
            return null;
        });
        const client = createMockClient({ request });

        const result = await callSearchTool(client, {
            action: 'criteria_save',
            name: 'wiki-docs',
            obj: { k: 'docs' },
        }, buildDefaultToolConfig().search, { canRead: () => true } as never);

        expect(parseResult(result)).toMatchObject({ success: true, saved: true, name: 'wiki-docs' });
    });

    it('criteria_save rejects a missing obj before calling the kernel', async () => {
        const request = vi.fn();
        const result = await callSearchTool(createMockClient({ request }), {
            action: 'criteria_save',
            name: 'wiki-docs',
        }, buildDefaultToolConfig().search, { canRead: () => true } as never);

        expect(parseResult(result).error.message).toContain('Invalid arguments');
        expect(request).not.toHaveBeenCalled();
    });

    it('criteria_remove forwards the criterion name to removeCriterion', async () => {
        const request = vi.fn(async (endpoint: string, body: unknown) => {
            expect(endpoint).toBe('/api/storage/removeCriterion');
            expect(body).toEqual({ name: 'wiki-docs' });
            return null;
        });
        const client = createMockClient({ request });

        const result = await callSearchTool(client, {
            action: 'criteria_remove',
            name: 'wiki-docs',
        }, buildDefaultToolConfig().search, { canRead: () => true } as never);

        expect(parseResult(result)).toMatchObject({ success: true, removed: true, name: 'wiki-docs' });
    });
});

describe('search knowledge lexical-first pre-check', () => {
    const permMgr = { reload: vi.fn(async () => undefined), canRead: () => true, canWrite: () => true, canDelete: () => true, get: () => 'rwd', getAll: () => ({}) };

    it('returns a local full-text hit without semantic egress when every query token matches', async () => {
        const endpoints: string[] = [];
        const request = vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
            endpoints.push(endpoint);
            if (endpoint === '/api/query/sql') return String(body?.stmt).includes('namespace_probe') ? [] : [];
            if (endpoint === '/api/search/fullTextSearchBlock') {
                return {
                    blocks: [{ id: 'local-1', rootID: 'doc-1', box: 'nb-1', path: '/doc-1.sy', type: 'p', content: 'water commodification case study notes' }],
                    matchedBlockCount: 1,
                    matchedRootCount: 1,
                    pageCount: 1,
                };
            }
            throw new Error(`unexpected endpoint: ${endpoint}`);
        });

        const result = await callSearchTool(createMockClient({ request }), {
            action: 'knowledge',
            query: 'water commodification',
        }, buildDefaultToolConfig().search, permMgr as never);

        const parsed = parseResult(result);
        expect(parsed.retrievalMode).toBe('lexical_exact');
        expect(parsed.egressAvoided).toBe(true);
        expect(parsed.dataEgress).toBe(false);
        expect(parsed.externalCost).toBe(false);
        expect(parsed.data).toHaveLength(1);
        expect(endpoints).not.toContain('/api/search/semanticSearchBlock');
    });

    it('falls through to semantic search when no local block covers all tokens', async () => {
        const endpoints: string[] = [];
        const request = vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
            endpoints.push(endpoint);
            if (endpoint === '/api/query/sql') return [];
            if (endpoint === '/api/search/fullTextSearchBlock') {
                return { blocks: [{ id: 'x-1', box: 'nb-1', path: '/d.sy', content: 'something entirely different' }], matchedBlockCount: 1, matchedRootCount: 1, pageCount: 1 };
            }
            if (endpoint === '/api/search/semanticSearchBlock') {
                return { blocks: [{ id: 'sem-1', rootID: 'doc-1', box: 'nb-1', path: '/doc-1.sy', type: 'd', content: 'water commodification semantic hit' }], matchedBlockCount: 1, matchedRootCount: 1, pageCount: 1 };
            }
            return null;
        });

        const result = await callSearchTool(createMockClient({ request }), {
            action: 'knowledge',
            query: 'water commodification',
        }, buildDefaultToolConfig().search, permMgr as never);

        const parsed = parseResult(result);
        expect(parsed.retrievalMode).not.toBe('lexical_exact');
        expect(parsed.dataEgress).toBe(true);
        expect(endpoints).toContain('/api/search/semanticSearchBlock');
    });

    it('lexicalFirst=false skips the local probe entirely', async () => {
        const endpoints: string[] = [];
        const request = vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
            endpoints.push(endpoint);
            if (endpoint === '/api/query/sql') return [];
            if (endpoint === '/api/search/semanticSearchBlock') {
                return { blocks: [{ id: 'sem-1', rootID: 'doc-1', box: 'nb-1', path: '/doc-1.sy', type: 'd', content: 'water commodification semantic hit' }], matchedBlockCount: 1, matchedRootCount: 1, pageCount: 1 };
            }
            throw new Error(`unexpected endpoint: ${endpoint}`);
        });

        await callSearchTool(createMockClient({ request }), {
            action: 'knowledge',
            query: 'water commodification',
            lexicalFirst: false,
        }, buildDefaultToolConfig().search, permMgr as never);

        expect(endpoints).not.toContain('/api/search/fullTextSearchBlock');
        expect(endpoints).toContain('/api/search/semanticSearchBlock');
    });
});

describe('search get_backlinks refresh and diagnostics', () => {
    it('keeps the unscoped backlink call working through the global SQL index', async () => {
        const request = vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
            if (endpoint === '/api/query/sql') {
                const stmt = String(body?.stmt);
                if (stmt.includes("WHERE id = 'doc-1'") && stmt.includes('LIMIT 1')) {
                    return [{ id: 'doc-1', root_id: 'doc-1', box: 'nb-1', path: '/doc-1.sy', type: 'd' }];
                }
                if (stmt.includes('FROM spans s')) {
                    return [{ id: 'ref-1', root_id: 'other-doc', box: 'nb-1', path: '/other-doc.sy', type: 'p', content: 'ref' }];
                }
            }
            return [];
        });

        const result = await callSearchTool(createMockClient({ request }), {
            action: 'get_backlinks',
            id: 'doc-1',
            mode: 'links',
        }, buildDefaultToolConfig().search, { reload: vi.fn(async () => undefined), canRead: () => true } as never);

        const parsed = parseResult(result);
        expect(parsed.backlinks).toHaveLength(1);
        expect(parsed.backlinks[0].id).toBe('ref-1');
        expect(parsed.fallbackQuery).toBe('sql');
        expect(parsed.sourcePayloadMissing).toBeUndefined();
        expect(request).not.toHaveBeenCalledWith('/api/ref/getBacklinkDoc', expect.anything());
    });

    it('refreshes the backlink index once and recovers the native payload', async () => {
        let backlinkCalls = 0;
        let refreshCalls = 0;
        const request = vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
            if (endpoint === '/api/query/sql') {
                const stmt = String(body?.stmt);
                if (stmt.includes("WHERE id = 'doc-1'") && stmt.includes('LIMIT 1')) {
                    return [{ id: 'doc-1', root_id: 'doc-1', box: 'nb-1', path: '/doc-1.sy', hpath: '/Doc', type: 'p', content: 'x', markdown: 'x' }];
                }
                return [];
            }
            if (endpoint === '/api/ref/getBacklinkDoc') {
                backlinkCalls += 1;
                return backlinkCalls === 1 ? null : { backlinks: [{ id: 'block-1', box: 'nb-1', path: '/doc-1.sy' }] };
            }
            if (endpoint === '/api/ref/refreshBacklink') {
                refreshCalls += 1;
                return null;
            }
            return null;
        });

        const result = await callSearchTool(createMockClient({ request }), {
            action: 'get_backlinks',
            id: 'doc-1',
            refTreeID: 'source-doc',
            mode: 'links',
        }, buildDefaultToolConfig().search, { reload: vi.fn(async () => undefined), canRead: () => true } as never);

        const parsed = parseResult(result);
        expect(parsed.backlinks).toHaveLength(1);
        expect(parsed.fallbackUsed).toBeUndefined();
        expect(parsed.backlinkDiagnostics).toMatchObject({ refreshed: true, nativeRecoveredAfterRefresh: true });
        expect(refreshCalls).toBe(1);
        expect(backlinkCalls).toBe(2);
    });

    it('falls back to refs-table SQL after refresh still misses and reports counts', async () => {
        let refreshCalls = 0;
        const request = vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
            if (endpoint === '/api/query/sql') {
                const stmt = String(body?.stmt);
                if (stmt.includes("WHERE id = 'doc-1'") && stmt.includes('LIMIT 1')) {
                    return [{ id: 'doc-1', root_id: 'doc-1', box: 'nb-1', path: '/doc-1.sy', hpath: '/Doc', type: 'p', content: 'x', markdown: 'x' }];
                }
                if (stmt.includes('COUNT(*)')) return [{ backlink_count: 2, mention_count: 1 }];
                if (stmt.includes('block-ref')) {
                    return [{ id: 'span-block-1', root_id: 'doc-9', box: 'nb-1', path: '/doc-9.sy', hpath: '/Doc 9', type: 'p', content: 'ref', markdown: 'ref' }];
                }
                return [];
            }
            if (endpoint === '/api/ref/getBacklinkDoc') return null;
            if (endpoint === '/api/ref/refreshBacklink') {
                refreshCalls += 1;
                return null;
            }
            return null;
        });

        const result = await callSearchTool(createMockClient({ request }), {
            action: 'get_backlinks',
            id: 'doc-1',
            refTreeID: 'source-doc',
            mode: 'links',
        }, buildDefaultToolConfig().search, { reload: vi.fn(async () => undefined), canRead: () => true } as never);

        const parsed = parseResult(result);
        expect(parsed.fallbackUsed).toBe(true);
        expect(parsed.backlinks).toHaveLength(1);
        expect(parsed.backlinkDiagnostics).toMatchObject({
            refreshed: true,
            nativeRecoveredAfterRefresh: false,
            refsTableBacklinkCount: 2,
            refsTableBackmentionCount: 1,
        });
        expect(refreshCalls).toBe(1);
    });
});


it('数据库反链筛选只使用原生筛选结果，缺失时不降级为 SQL', async () => {
    const request = vi.fn(async (endpoint: string, body: any): Promise<any> => {
        if (endpoint === '/api/system/version') return '3.8.9';
        if (endpoint === '/api/ref/getBacklink2') return { backlinks: [] };
        throw new Error(`未模拟接口：${endpoint}`);
    });
    const client = createMockClient({ request });
    const databaseFilter = { avID: '20261030000000-aaaaaaa', filters: [] };
    expect(await getBacklinksWithDiagnostics(client, 'target', { mode: 'links', databaseFilter })).toEqual({ backlinks: [], backmentions: [] });
    expect(request).toHaveBeenCalledWith('/api/ref/getBacklink2', expect.objectContaining({ sourceFilter: { database: databaseFilter }, includeMentions: false }));
    request.mockImplementation(async endpoint => endpoint === '/api/system/version' ? '3.8.9' : null);
    await expect(getBacklinksWithDiagnostics(client, 'target', { mode: 'links', databaseFilter })).rejects.toThrow('不会降级');
    expect(request).not.toHaveBeenCalledWith('/api/query/sql', expect.anything());
});
