import { slimToolResult } from '@/core/slim-response';
import { describe, expect, it, vi } from 'vitest';

import { buildDefaultToolConfig } from '@/core/config';
import { DocumentMoveSchema } from '@/core/types';
import { callDocumentTool, DOCUMENT_VARIANTS, listDocumentTools } from '@/tools/document';
import { createMockClient } from '../../helpers/mock-client';
import { parseResult } from '../../helpers/parse-result';

describe('document tool extended actions', () => {
    it('exposes filetree enhancement actions in the grouped schema', () => {
        const config = buildDefaultToolConfig();
        const [tool] = listDocumentTools(config.document);
        const actionDescription = tool.inputSchema.properties.action.description;
        expect(actionDescription).toContain('lookup');
        expect(actionDescription).toContain('duplicate');
        expect(actionDescription).toContain('export_markdown');
        expect(actionDescription).not.toContain('create_empty');
        expect(actionDescription).not.toContain('get_path');
        expect(actionDescription).not.toContain('get_hpath');
        expect(actionDescription).not.toContain('get_ids');
        expect(actionDescription).not.toContain('heading_to_doc');
        expect(actionDescription).not.toContain('doc_to_heading');
        expect(actionDescription).toContain('get_outline');
        expect(actionDescription).not.toContain('get_child_sort_mode');
        expect(actionDescription).not.toContain('set_child_sort_mode');
    });
});

it('仅向原生导出透传已校验的单次选项，保留零和关闭值', async () => {
    const id = '20240601010101-abcdefg';
    const request = vi.fn(async (endpoint: string) => {
        if (endpoint === '/api/query/sql') return [{ id, root_id: id, box: 'nb', path: '/' + id + '.sy', type: 'd' }];
        if (endpoint === '/api/notebook/lsNotebooks') return { notebooks: [{ id: 'nb', closed: false }] };
        if (endpoint === '/api/export/exportMdContent') return { hPath: '/测试', content: '正文' };
        throw Error(endpoint);
    });
    const options = { id, refMode: 2, embedMode: 0, yfm: false };
    const result = await callDocumentTool(createMockClient({ request }), { action: 'export_markdown', ...options },
        buildDefaultToolConfig().document, { canRead: () => true, reload: vi.fn(), get: () => 'rwd' } as never);
    expect(parseResult(result)).toMatchObject({ id, content: '正文' });
    expect(request).toHaveBeenCalledWith('/api/export/exportMdContent', options);
});

describe('document.reorder', () => {
    it('applies a complete sibling order and switches the notebook to custom sort mode', async () => {
        let orderedPaths: string[] = [];
        let sortMode = 2;
        const request = vi.fn(async (endpoint: string, body?: Record<string, any>) => {
            if (endpoint === '/api/notebook/lsNotebooks') {
                return { notebooks: [{ id: 'nb-1', name: 'Notebook', closed: false }] };
            }
            if (endpoint === '/api/notebook/getNotebookConf') return { box: 'nb-1', name: 'Notebook', conf: { sortMode } };
            if (endpoint === '/api/filetree/listDocsByPath') {
                return {
                    box: 'nb-1',
                    files: [
                        { id: 'doc-a', path: '/a.sy', hPath: '/A', name: 'A.sy' },
                        { id: 'doc-b', path: '/b.sy', hPath: '/B', name: 'B.sy' },
                    ],
                };
            }
            if (endpoint === '/api/filetree/changeSort') {
                orderedPaths = body?.paths ?? [];
                return null;
            }
            if (endpoint === '/api/notebook/setNotebookConf') {
                sortMode = body?.conf?.sortMode;
                return null;
            }
            if (endpoint.startsWith('/api/ui/')) return null;
            throw new Error(`Unexpected endpoint: ${endpoint}`);
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: () => true,
            canRead: () => true,
            canDelete: () => true,
            get: () => 'rwd',
        };

        const result = await callDocumentTool(createMockClient({ request }), {
            action: 'reorder', parentID: 'nb-1', orderedIDs: ['doc-b', 'doc-a'],
        }, buildDefaultToolConfig().document, permMgr as never);

        expect(parseResult(result)).toMatchObject({
            success: true,
            order: ['doc-b', 'doc-a'],
            previousOrder: ['doc-a', 'doc-b'],
            sortModeChanged: true,
        });
        expect(orderedPaths).toEqual(['/b.sy', '/a.sy']);
        expect(sortMode).toBe(6);
    });

    it('uses a document-local custom sort mode on SiYuan 3.8.1', async () => {
        let orderedPaths: string[] = [];
        let declaredSortMode = 2;
        const request = vi.fn(async (endpoint: string, body?: Record<string, any>) => {
            if (endpoint === '/api/notebook/lsNotebooks') {
                return { notebooks: [{ id: 'nb-1', name: 'Notebook', closed: false }] };
            }
            if (endpoint === '/api/query/sql') return [{
                id: 'doc-parent', root_id: 'doc-parent', box: 'nb-1', path: '/parent.sy', hpath: '/Parent', type: 'd',
            }];
            if (endpoint === '/api/notebook/getNotebookConf') return { box: 'nb-1', name: 'Notebook', conf: { sortMode: 2 } };
            if (endpoint === '/api/attr/getBlockAttrs') return { 'custom-sy-subdoc-sort-mode': String(declaredSortMode) };
            if (endpoint === '/api/filetree/listDocsByPath') {
                return {
                    box: 'nb-1', path: '/parent.sy', effectiveSortMode: declaredSortMode,
                    files: [
                        { id: 'doc-a', path: '/parent/a.sy', hPath: '/Parent/A', name: 'A.sy' },
                        { id: 'doc-b', path: '/parent/b.sy', hPath: '/Parent/B', name: 'B.sy' },
                    ],
                };
            }
            if (endpoint === '/api/filetree/changeSort') {
                orderedPaths = body?.paths ?? [];
                return null;
            }
            if (endpoint === '/api/filetree/setDocSortMode') {
                declaredSortMode = body?.sortMode;
                return null;
            }
            if (endpoint === '/api/notebook/setNotebookConf') throw new Error('must not mutate notebook sort mode');
            if (endpoint.startsWith('/api/ui/')) return null;
            throw new Error(`Unexpected endpoint: ${endpoint}`);
        });
        const permMgr = {
            reload: vi.fn(async () => undefined), canWrite: () => true, canRead: () => true, canDelete: () => true, get: () => 'rwd',
        };

        const result = await callDocumentTool(createMockClient({ request }), {
            action: 'reorder', parentID: 'doc-parent', orderedIDs: ['doc-b', 'doc-a'],
        }, buildDefaultToolConfig().document, permMgr as never);

        expect(parseResult(result)).toMatchObject({
            success: true,
            order: ['doc-b', 'doc-a'],
            sortModeChanged: true,
            sortModeScope: 'document',
        });
        expect(orderedPaths).toEqual(['/parent/b.sy', '/parent/a.sy']);
        expect(declaredSortMode).toBe(6);
    });
});

it('用直属块顺序找二级章节的插入锚点，空节使用标题', async () => {
    const request = vi.fn(async (endpoint: string) => {
        if (endpoint === '/api/query/sql') return [{ id: 'doc', root_id: 'doc', box: 'nb', path: '/doc.sy', type: 'd' }];
        if (endpoint === '/api/block/getChildBlocks') return [
            { id: 'h2a', type: 'h', subType: 'h2', content: '第一节' },
            { id: 'p', type: 'p', content: '不应返回正文' },
            { id: 'h3', type: 'h', subType: 'h3' },
            { id: 'h2b', type: 'h', subType: 'h2', content: '第二节' },
            { id: 'h1', type: 'h', subType: 'h1' },
            { id: 'p2', type: 'p' },
        ];
        throw new Error(endpoint);
    });
    const permissions = { reload: vi.fn(), canRead: () => true, get: () => 'r' };
    const result = await callDocumentTool(createMockClient({ request }), { action: 'get_insertion_points', id: 'doc' },
        buildDefaultToolConfig().document, permissions as never);
    expect(parseResult(result)).toEqual({ id: 'doc', sectionCount: 2, sections: [
        { headingId: 'h2a', title: '第一节', lastBlockId: 'h3', previousID: 'h3', blockCount: 2 },
        { headingId: 'h2b', title: '第二节', lastBlockId: null, previousID: 'h2b', blockCount: 0 },
    ] });
});

describe('document.get_outline', () => {
    it('returns the native heading tree after resolving document permission context', async () => {
        const outline = [{
            id: 'heading-1',
            name: 'Heading 1',
            rootID: 'doc-1',
            depth: 0,
            blocks: [{
                id: 'heading-2',
                content: 'Heading 2',
                depth: 1,
                children: [{ id: 'heading-3', name: 'Heading 3' }],
            }],
            children: [],
        }];
        const client = createMockClient({
            request: vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
                if (endpoint === '/api/query/sql') {
                    return [{
                        id: 'doc-1',
                        root_id: 'doc-1',
                        box: 'nb-1',
                        path: '/doc-1.sy',
                        hpath: '/Doc 1',
                        content: 'Doc 1',
                        type: 'd',
                    }];
                }
                if (endpoint === '/api/outline/getDocOutline') {
                    expect(body).toEqual({
                        id: 'doc-1',
                        preview: true,
                        notebook: 'nb-1',
                    });
                    return outline;
                }
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canRead: vi.fn(() => true),
            get: vi.fn(() => 'r'),
        };

        const result = await callDocumentTool(
            client,
            { action: 'get_outline', id: 'doc-1', preview: true },
            buildDefaultToolConfig().document,
            permMgr as never,
        );

        expect(parseResult(result)).toEqual({
            id: 'doc-1',
            notebook: 'nb-1',
            preview: true,
            headingCount: 3,
            outline,
        });
        const limited = await callDocumentTool(client,
            { action: 'get_outline', id: 'doc-1', preview: true, limit: 2 },
            buildDefaultToolConfig().document, permMgr as never);
        expect(parseResult(slimToolResult(limited, { category: 'document', action: 'get_outline' }))).toMatchObject({
            headingCount: 3, returnedHeadingCount: 2, omittedHeadingCount: 1, truncated: true,
            outline: [{ ...outline[0], blocks: [{ ...outline[0].blocks[0], children: [] }] }],
        });
        expect(outline[0].blocks).toHaveLength(1);
    });
});

describe('document.get_doc markdown', () => {
    it('publishes block-window parameters without legacy page/pageSize fields', () => {
        const variant = DOCUMENT_VARIANTS.find((item) => item.action === 'get_doc');

        expect(variant?.schema.properties?.page).toBeUndefined();
        expect(variant?.schema.properties?.pageSize).toBeUndefined();
        expect(variant?.schema.properties?.blockStart?.minimum).toBe(0);
        expect(variant?.schema.properties?.blockLimit?.maximum).toBe(200);
        expect(variant?.schema.properties?.tokenBudget?.maximum).toBe(32000);
    });

    it('returns editable kramdown with SiYuan double-link markdown', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
                if (endpoint === '/api/block/getDocInfo') {
                    return { id: body?.id, rootID: 'doc-1', box: 'nb-1', path: '/doc-1.sy' };
                }
                if (endpoint === '/api/notebook/lsNotebooks') {
                    return { notebooks: [{ id: 'nb-1', name: 'Notebook', closed: false }] };
                }
                if (endpoint === '/api/query/sql') {
                    const stmt = String(body?.stmt ?? '');
                    if (stmt.includes("WHERE id = 'doc-1'")) {
                        return [{ id: 'doc-1', root_id: 'doc-1', box: 'nb-1', path: '/doc-1.sy', hpath: '/Doc 1', content: 'Doc 1', type: 'd' }];
                    }
                    return [];
                }
                if (endpoint === '/api/block/getChildBlocks') {
                    if (body?.id === 'doc-1') return [{ id: 'block-1', type: 'p' }];
                    return [];
                }
                if (endpoint === '/api/block/getBlockKramdown') {
                    return {
                        id: 'block-1',
                        kramdown: 'See <span data-type="block-ref" data-subtype="s" data-id="20240601010101-abcdefg">目标文档</span>\n{: id="block-1"}',
                    };
                }
                if (endpoint === '/api/filetree/getHPathByID') return '/Doc 1';
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canRead: vi.fn(() => true),
            get: vi.fn(() => 'rwd'),
        };

        const result = await callDocumentTool(
            client,
            { action: 'get_doc', id: 'doc-1' },
            buildDefaultToolConfig().document,
            permMgr as never,
        );
        const parsed = parseResult(result);

        expect(parsed.content).toBe('See ((20240601010101-abcdefg "目标文档"))');
        expect(parsed.hPath).toBe('/Doc 1');
        expect(parsed).toMatchObject({
            blockStart: 0,
            blockLimit: 50,
            returnedBlocks: 1,
            totalBlocks: 1,
            tokenBudget: 2000,
            truncated: false,
            hasNextWindow: false,
        });
        expect(client.request).not.toHaveBeenCalledWith('/api/export/exportMdContent', expect.anything());
    });

    it('rejects removed page/pageSize character pagination', async () => {
        const result = await callDocumentTool(
            createMockClient(),
            { action: 'get_doc', id: 'doc-1', page: 1, pageSize: 100 },
            buildDefaultToolConfig().document,
            {} as never,
        );

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('validation_error');
        expect(result.content[0].text).toContain('character pagination was removed');
    });
});

describe('document.move schema', () => {
    it('declares the same move shapes accepted by runtime validation', () => {
        const move = DOCUMENT_VARIANTS.find((variant) => variant.action === 'move');

        expect(move?.schema.required).toEqual(['action']);
        expect(move?.schema.properties?.notebook).toBeUndefined();
        expect(move?.schema.properties?.path).toBeUndefined();
        expect(move?.schema.properties?.fromPaths?.type).toBe('array');
        expect(move?.schema.properties?.toNotebook?.type).toBe('string');
        expect(move?.schema.properties?.toPath?.type).toBe('string');
        expect(move?.schema.properties?.fromIDs?.type).toBe('array');
        expect(move?.schema.properties?.toID?.type).toBe('string');
    });

    it('accepts both runtime-suggested move shapes', () => {
        expect(DocumentMoveSchema.safeParse({
            action: 'move',
            fromIDs: ['20260424090835-7zk12km'],
            toID: '20260424090835-mgazf66',
        }).success).toBe(true);

        expect(DocumentMoveSchema.safeParse({
            action: 'move',
            fromPaths: ['/20260424090835-rx6ds6g/20260424090835-7zk12km.sy'],
            toNotebook: '20260424090835-rx6ds6g',
            toPath: '/20260424090835-rx6ds6g/20260424090835-mgazf66.sy',
        }).success).toBe(true);
    });

    it('ignores blank legacy path fields instead of switching validation modes', () => {
        const result = DocumentMoveSchema.safeParse({
            action: 'move',
            path: '',
            notebook: '',
            fromIDs: ['20260424090835-7zk12km'],
            toID: '20260424090835-mgazf66',
        });

        expect(result.success).toBe(true);
    });

    it('returns a concise tool validation error when fromIDs is not an array', async () => {
        const config = buildDefaultToolConfig().document;
        config.actions.move = true;
        const result = await callDocumentTool(
            {} as never,
            { action: 'move', fromIDs: '20260422174709-kti2yfj', toID: '20260407011653-t80igcv' },
            config,
            {} as never,
        );
        const payload = JSON.parse(result.content[0].text);

        expect(result.isError).toBe(true);
        expect(payload.error.type).toBe('validation_error');
        expect(payload.error.message).toBe('Invalid arguments for document(action="move").');
        expect(payload.error.fields[0].path).toBe('fromIDs');
        expect(payload.error.fields[0].message).toBe('fromIDs has an invalid type.');
    });

    it('returns a specific unknown_action error for unsupported actions', async () => {
        const result = await callDocumentTool(
            {} as never,
            { action: 'not_exist_action', id: '20210808180117-czbujy4' },
            buildDefaultToolConfig().document,
            {} as never,
        );
        const payload = JSON.parse(result.content[0].text);

        expect(result.isError).toBe(true);
        expect(payload.error.type).toBe('unknown_action');
        expect(payload.error.message).toBe('Unknown action "not_exist_action" for tool "document".');
        expect(payload.error.validActions).toContain('create');
        expect(payload.error.validActions).toContain('help');
        expect(payload.error.validActions).not.toContain('not_exist_action');
    });
});

describe('document.lookup path compatibility', () => {
    it('创建文档前警告并拒绝网格与 HTML 表格', async () => {
        for (const markdown of [
            '说明\n\n> +---+\n> | A |\n> +===+\n> | B |\n> +---+',
            '说明\n\n<table><tr><td>24.83\n\n[22.47,27.18]</td></tr></table>',
        ]) {
            const request = vi.fn();
            const permMgr = { reload: vi.fn(), canWrite: vi.fn(() => true) };
            const result = await callDocumentTool(createMockClient({ request }), {
                action: 'create', notebook: 'nb-1', path: '/附录', markdown,
            }, buildDefaultToolConfig().document, permMgr as never);
            expect(result.isError).toBe(true);
            expect(parseResult(result).error.message).toMatch(/(Pandoc 网格表格|HTML 表格).*第 3 行/);
            expect(request).not.toHaveBeenCalled();
        }
    });

    it('表格出错时返回原始 Markdown 的数学竖线行列与摘录', async () => {
        const row = '> | 😀 | $|x|$ |';
        const markdown = `# 附录\r\n\r\n> | 指标 | 数值 |\r\n> | --- | --- |\r\n${row}`;
        const request = vi.fn();
        const result = await callDocumentTool(createMockClient({ request }), {
            action: 'create', notebook: 'nb-1', path: '/附录', markdown,
        }, buildDefaultToolConfig().document, { reload: vi.fn(), canWrite: vi.fn(() => true) } as never);
        expect(result.isError).toBe(true);
        expect(parseResult(result).error.diagnostics).toEqual([expect.objectContaining({
            line: 5, column: 10, rule: 'table_math_pipe', snippet: row, expectedColumns: 2, actualColumns: 4,
        })]);
        expect(request).not.toHaveBeenCalled();
    });

    it('strips duplicate leading title heading when creating a document', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string) => {
                if (endpoint === '/api/filetree/createDocWithMd') return 'doc-1';
                if (endpoint.startsWith('/api/ui/')) return null;
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: vi.fn(() => true),
            get: vi.fn(() => 'rwd'),
        };

        const result = await callDocumentTool(
            client,
            { action: 'create', notebook: 'nb-1', path: '/Inbox/New Child', markdown: '# New Child\n\nBody' },
            buildDefaultToolConfig().document,
            permMgr as never,
        );

        expect(parseResult(result)).toMatchObject({ success: true, id: 'doc-1' });
        expect(client.request).toHaveBeenCalledWith('/api/filetree/createDocWithMd', {
            notebook: 'nb-1',
            path: '/Inbox/New Child',
            markdown: 'Body',
        });
    });

    it('keeps a leading h1 when it does not match the document title', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string) => {
                if (endpoint === '/api/filetree/createDocWithMd') return 'doc-1';
                if (endpoint.startsWith('/api/ui/')) return null;
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: vi.fn(() => true),
            get: vi.fn(() => 'rwd'),
        };

        await callDocumentTool(
            client,
            { action: 'create', notebook: 'nb-1', path: '/Inbox/New Child', markdown: '# Different Heading\n\nBody' },
            buildDefaultToolConfig().document,
            permMgr as never,
        );

        expect(client.request).toHaveBeenCalledWith('/api/filetree/createDocWithMd', {
            notebook: 'nb-1',
            path: '/Inbox/New Child',
            markdown: '# Different Heading\n\nBody',
        });
    });

    it('expands naked block references when creating a document', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
                if (endpoint === '/api/query/sql' && String(body?.stmt).includes('20260508123456-abcdefg')) {
                    return [{ id: '20260508123456-abcdefg', box: 'nb-1', path: '/ref.sy' }];
                }
                if (endpoint === '/api/block/getBlockKramdown' && body?.id === '20260508123456-abcdefg') {
                    return { id: body.id, kramdown: '完整标题\n{: id="20260508123456-abcdefg"}' };
                }
                if (endpoint === '/api/filetree/createDocWithMd') return 'doc-1';
                if (endpoint.startsWith('/api/ui/')) return null;
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: vi.fn(() => true),
            canRead: vi.fn(() => true),
            get: vi.fn(() => 'rwd'),
        };

        await callDocumentTool(
            client,
            { action: 'create', notebook: 'nb-1', path: '/Inbox/New Child', markdown: 'See ((20260508123456-abcdefg))' },
            buildDefaultToolConfig().document,
            permMgr as never,
        );

        expect(client.request).toHaveBeenCalledWith('/api/filetree/createDocWithMd', {
            notebook: 'nb-1',
            path: '/Inbox/New Child',
            markdown: "See ((20260508123456-abcdefg '完整标题'))",
        });
    });

    it('falls back to the id as anchor when a naked block reference cannot be resolved during document creation', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string) => {
                if (endpoint === '/api/block/getBlockKramdown') throw new Error('missing block');
                if (endpoint === '/api/block/getBlockInfo') throw new Error('missing block');
                if (endpoint === '/api/filetree/createDocWithMd') return 'doc-1';
                if (endpoint.startsWith('/api/ui/')) return null;
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: vi.fn(() => true),
            get: vi.fn(() => 'rwd'),
        };

        const result = await callDocumentTool(
            client,
            { action: 'create', notebook: 'nb-1', path: '/Inbox/New Child', markdown: 'See ((20250321001215-j3k2u2v))' },
            buildDefaultToolConfig().document,
            permMgr as never,
        );
        const parsed = parseResult(result);

        expect(result.isError).toBeUndefined();
        expect(parsed.warning).toBe('Some naked block references used the block ID as fallback anchor text.');
        expect(parsed.hint).toContain('fallback anchor text');
        expect(client.request).toHaveBeenCalledWith('/api/filetree/createDocWithMd', {
            notebook: 'nb-1',
            path: '/Inbox/New Child',
            markdown: "See ((20250321001215-j3k2u2v '20250321001215-j3k2u2v'))",
        });
    });

    it('allows siyuan block links when creating a document with a hint', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string) => {
                if (endpoint === '/api/filetree/createDocWithMd') return 'doc-1';
                if (endpoint.startsWith('/api/ui/')) return null;
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: vi.fn(() => true),
            get: vi.fn(() => 'rwd'),
        };

        const result = await callDocumentTool(
            client,
            { action: 'create', notebook: 'nb-1', path: '/Inbox/New Child', markdown: '[目标](siyuan://blocks/20260508123456-abcdefg)' },
            buildDefaultToolConfig().document,
            permMgr as never,
        );
        const parsed = parseResult(result);

        expect(result.isError).toBeUndefined();
        expect(parsed.warning).toBe('siyuan://blocks Markdown links create mentions, not backlinks.');
        expect(parsed.hint).toContain('mentions, not backlinks');
        expect(client.request).toHaveBeenCalledWith('/api/filetree/createDocWithMd', {
            notebook: 'nb-1',
            path: '/Inbox/New Child',
            markdown: '[目标](siyuan://blocks/20260508123456-abcdefg)',
        });
    });

    it('allows footnote-style references when creating a document with a hint', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string) => {
                if (endpoint === '/api/filetree/createDocWithMd') return 'doc-1';
                if (endpoint.startsWith('/api/ui/')) return null;
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: vi.fn(() => true),
            get: vi.fn(() => 'rwd'),
        };

        const result = await callDocumentTool(
            client,
            { action: 'create', notebook: 'nb-1', path: '/Inbox/New Child', markdown: '正文[^1]\n\n[^1]: 角注内容' },
            buildDefaultToolConfig().document,
            permMgr as never,
        );
        const parsed = parseResult(result);

        expect(result.isError).toBeUndefined();
        expect(parsed.warning).toBe('Footnote-style references create footnotes or note markers, not backlinks.');
        expect(parsed.hint).toContain('not SiYuan backlinks');
        expect(client.request).toHaveBeenCalledWith('/api/filetree/createDocWithMd', {
            notebook: 'nb-1',
            path: '/Inbox/New Child',
            markdown: '正文[^1]\n\n[^1]: 角注内容',
        });
    });

    it('allows footnote-looking text inside code blocks when creating a document', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string) => {
                if (endpoint === '/api/filetree/createDocWithMd') return 'doc-1';
                if (endpoint.startsWith('/api/ui/')) return null;
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canWrite: vi.fn(() => true),
            get: vi.fn(() => 'rwd'),
        };
        const markdown = '```\\n[^1] 教程：这是脚注语法示例\\n```';

        const result = await callDocumentTool(
            client,
            { action: 'create', notebook: 'nb-1', path: '/Inbox/New Child', markdown },
            buildDefaultToolConfig().document,
            permMgr as never,
        );
        const parsed = parseResult(result);

        expect(result.isError).toBeUndefined();
        expect(parsed.warning).toBe('Footnote-style references create footnotes or note markers, not backlinks.');
        expect(client.request).toHaveBeenCalledWith('/api/filetree/createDocWithMd', {
            notebook: 'nb-1',
            path: '/Inbox/New Child',
            markdown,
        });
    });

    it('adds notebookName when resolving a document by hpath', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string) => {
                if (endpoint === '/api/notebook/lsNotebooks') {
                    return { notebooks: [{ id: 'nb-1', name: 'Project Notes', icon: '', sort: 0, closed: false }] };
                }
                if (endpoint === '/api/filetree/getIDsByHPath') return ['doc-1'];
                if (endpoint === '/api/filetree/getPathByID') return { notebook: 'nb-1', path: '/doc-1.sy' };
                if (endpoint === '/api/block/getDocInfo') return { id: 'doc-1' };
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canRead: vi.fn(() => true),
            get: vi.fn(() => 'rwd'),
        };

        const result = await callDocumentTool(
            client,
            { action: 'lookup', notebook: 'nb-1', hpath: '/Projects/Plan', include: ['id', 'path', 'hpath'] },
            buildDefaultToolConfig().document,
            permMgr as never,
        );
        const payload = parseResult(result) as Record<string, unknown>;

        expect(payload).toEqual({
            humanPath: {
                notebookName: 'Project Notes',
                hPath: '/Projects/Plan',
            },
            idPath: {
                id: 'doc-1',
                ids: ['doc-1'],
                notebook: 'nb-1',
                path: '/doc-1.sy',
            },
        });
    });

    it('falls back to SQL when getIDsByHPath misses duplicate hpath documents', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
                if (endpoint === '/api/notebook/lsNotebooks') {
                    return { notebooks: [{ id: 'nb-1', name: 'Project Notes', icon: '', sort: 0, closed: false }] };
                }
                if (endpoint === '/api/filetree/getIDsByHPath') return [];
                if (endpoint === '/api/query/sql') {
                    const stmt = String(body?.stmt ?? '');
                    if (stmt.includes("hpath = '/Projects/Plan'")) {
                        return [{ id: 'doc-2' }, { id: 'doc-1' }];
                    }
                    if (stmt.includes("id = 'doc-2'")) {
                        return [{
                            id: 'doc-2',
                            root_id: 'doc-2',
                            box: 'nb-1',
                            path: '/doc-2.sy',
                            hpath: '/Projects/Plan',
                            content: 'Plan',
                            type: 'd',
                        }];
                    }
                    throw new Error(`Unexpected SQL: ${stmt}`);
                }
                if (endpoint === '/api/filetree/getPathByID') return { notebook: 'nb-1', path: '/doc-2.sy' };
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canRead: vi.fn(() => true),
            get: vi.fn(() => 'rwd'),
        };

        const result = await callDocumentTool(
            client,
            { action: 'lookup', notebook: 'nb-1', hpath: '/Projects/Plan', include: ['ids', 'path', 'hpath'] },
            buildDefaultToolConfig().document,
            permMgr as never,
        );
        const payload = parseResult(result) as Record<string, unknown>;

        expect(result.isError).toBeUndefined();
        expect(payload).toEqual({
            status: 'ambiguous',
            humanPath: {
                notebookName: 'Project Notes',
                hPath: '/Projects/Plan',
            },
            idPath: {
                ids: ['doc-2', 'doc-1'],
                notebook: 'nb-1',
            },
        });
    });

    it('interprets non-storage path input as hpath and returns the storage path', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string) => {
                if (endpoint === '/api/notebook/lsNotebooks') {
                    return { notebooks: [{ id: 'nb-1', name: 'Project Notes', icon: '', sort: 0, closed: false }] };
                }
                if (endpoint === '/api/filetree/getIDsByHPath') return ['doc-1'];
                if (endpoint === '/api/filetree/getPathByID') return { notebook: 'nb-1', path: '/doc-1.sy' };
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
        const permMgr = {
            reload: vi.fn(async () => undefined),
            canRead: vi.fn(() => true),
            get: vi.fn(() => 'rwd'),
        };

        const result = await callDocumentTool(
            client,
            { action: 'lookup', notebook: 'nb-1', path: '/AI Interface Root 20260427_144409', include: ['id', 'path', 'hpath'] },
            buildDefaultToolConfig().document,
            permMgr as never,
        );
        const payload = parseResult(result) as Record<string, unknown>;

        expect(result.isError).toBeUndefined();
        expect(payload).toEqual({
            humanPath: {
                notebookName: 'Project Notes',
                hPath: '/AI Interface Root 20260427_144409',
            },
            idPath: {
                id: 'doc-1',
                ids: ['doc-1'],
                notebook: 'nb-1',
                path: '/doc-1.sy',
            },
        });
        expect(client.request).not.toHaveBeenCalledWith('/api/filetree/getHPathByPath', expect.anything());
    });
});


it('3.8.9 按标题段定位并在明确根位置创建，保留标题内的斜杠', async () => {
    const identity = { id: '20261030000000-aaaaaaa', notebook: 'nb-1', parentID: null, path: '/20261030000000-aaaaaaa.sy', title: { format: 'plain', text: 'A/B', empty: false }, segments: [{ id: '20261030000000-aaaaaaa', text: 'A/B', empty: false }], depth: 1, displayPath: '/A/B', revision: 'rev-1' };
    const request = vi.fn(async (endpoint: string, body: any): Promise<any> => {
        if (endpoint === '/api/system/version') return '3.8.9';
        if (endpoint === '/api/filetree/resolveDocPath') return { status: 'resolved', resolved: identity, candidates: [], candidatesTruncated: false };
        if (endpoint === '/api/filetree/createDocByParent') return { id: body.id, document: { ...identity, id: body.id } };
        if (endpoint.startsWith('/api/ui/')) return null;
        throw new Error(`未模拟接口：${endpoint}`);
    });
    const client = createMockClient({ request });
    const permissions = { reload: vi.fn(async () => undefined), canRead: () => true, canWrite: () => true, get: () => 'rw' };
    const found = parseResult(await callDocumentTool(client, { action: 'lookup', notebook: 'nb-1', segments: ['A/B'] }, buildDefaultToolConfig().document, permissions as never));
    expect(found).toMatchObject({ status: 'resolved', identity });
    const created = parseResult(await callDocumentTool(client, { action: 'create', notebook: 'nb-1', parentID: null, title: 'A/B', markdown: '正文' }, buildDefaultToolConfig().document, permissions as never));
    expect(created).toMatchObject({ success: true, title: 'A/B' });
    expect(request).toHaveBeenCalledWith('/api/filetree/resolveDocPath', { notebook: 'nb-1', start: { kind: 'root' }, segments: ['A/B'] });
    expect(request).toHaveBeenCalledWith('/api/filetree/createDocByParent', expect.objectContaining({ parentID: null, title: { format: 'plain', text: 'A/B' } }));
    expect(request).not.toHaveBeenCalledWith('/api/filetree/createDocWithMd', expect.anything());
});
