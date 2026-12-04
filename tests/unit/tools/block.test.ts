import { describe, expect, it, vi } from 'vitest';

import { buildDefaultToolConfig } from '@/core/config';
import { BLOCK_VARIANTS, callBlockTool, listBlockTools } from '@/tools/block';
import { readBlockPatchTableState } from '@/tools/block/handlers';
import { isMissingBlockError } from '@/tools/internal/errorTranslation';
import { createMockClient } from '../../helpers/mock-client';
import { parseResult } from '../../helpers/parse-result';

describe('block tool', () => {
    it('聚合 schema 同时公开批量读取模式与原始替换模式', () => {
        const [tool] = listBlockTools(buildDefaultToolConfig().block);
        expect(tool.inputSchema.properties.mode.enum).toEqual(expect.arrayContaining(['md', 'textmark', 'kramdown_raw']));
    });

    const permMgr = {
        reload: async () => undefined,
        canWrite: () => true,
        canRead: () => true,
        canDelete: () => true,
        get: () => 'rwd',
    };

    function createTestDom(kramdown: string) {
        const content = kramdown.replace(/\n?\{:[\s\S]*$/, '');
        return `<div data-node-id="block-1" data-type="NodeParagraph">${content.replace(/\n/g, '<br>')}</div>`;
    }

    function createBlockReplaceClient(
        kramdown = 'alpha\nbudget line\nbudget tail',
        dom = createTestDom(kramdown),
        attrs: Record<string, string> = {},
    ) {
        return createMockClient({
            request: vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
                if (endpoint === '/api/query/sql') {
                    return [{
                        id: body?.id ?? 'block-1',
                        root_id: 'doc-1',
                        box: 'nb-1',
                        path: '/doc-1.sy',
                        hpath: '/Doc 1',
                        content: 'Doc 1',
                        type: 'p',
                    }];
                }
                if (endpoint === '/api/block/getBlockKramdown') {
                    return { id: body?.id, kramdown };
                }
                if (endpoint === '/api/block/getBlockDOM') {
                    return { id: body?.id, dom };
                }
                if (endpoint === '/api/attr/getBlockAttrs') {
                    return attrs;
                }
                if (endpoint === '/api/attr/setBlockAttrs') {
                    return null;
                }
                if (endpoint === '/api/block/updateBlock') {
                    return { updated: true };
                }
                if (endpoint === '/api/lute/md2html') {
                    return { html: `<p>${body?.markdown}</p>` };
                }
                if (endpoint.startsWith('/api/ui/')) {
                    return null;
                }
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
    }

    it('treats missing block API errors as non-existent blocks', () => {
        expect(isMissingBlockError(new Error('SiYuan API error: -1 - 未找到 ID 为 [invalid-block-id-12345] 的内容块'))).toBe(true);
        expect(isMissingBlockError(new Error('some other error'))).toBe(false);
    });

    it('exposes merged batch and daily-note actions in the grouped schema', () => {
        const config = buildDefaultToolConfig();
        const [tool] = listBlockTools(config.block);
        const actionDescription = tool.inputSchema.properties.action.description;
        expect(actionDescription).toContain('insert');
        expect(actionDescription).toContain('update');
        expect(actionDescription).toContain('replace');
        expect(actionDescription).toContain('batch_kramdown');
        expect(actionDescription).not.toContain('add_to_daily_note');
        expect(actionDescription).toContain('docs_info');
    });

    it('enforces knowledge metadata transitions through set_attrs', async () => {
        let attrs: Record<string, string> = { 'custom-verification-status': 'source-checked' };
        let duplicateName = false;
        let documentRoot = false;
        const client = createMockClient({
            request: vi.fn(async (endpoint: string, body?: Record<string, any>) => {
                if (endpoint === '/api/query/sql') {
                    if (String(body?.stmt || '').includes("COALESCE(name, '')")) return duplicateName ? [{ id: 'other', box: 'nb-1', name: 'same-name' }] : [];
                    return [{ id: 'block-1', root_id: documentRoot ? 'block-1' : 'doc-1', box: 'nb-1', path: '/doc-1.sy', hpath: '/Doc 1', content: 'Atom', type: documentRoot ? 'd' : 'p' }];
                }
                if (endpoint === '/api/attr/getBlockAttrs') {
                    if (body?.id === '20261201090000-session') return {
                        'custom-provenance-kind': 'session', 'custom-provenance-schema': '1',
                        'custom-provenance-project-id': 'project-test', 'custom-provenance-session-id': 'test-session',
                        'custom-provenance-session-key': 'session-key', 'custom-provenance-provider': 'other',
                        'custom-provenance-first-seen-at': '2026-12-01T00:00:00.000Z',
                    };
                    return attrs;
                }
                if (endpoint === '/api/block/getChildBlocks') return [{ id: 'index', type: 'h' }];
                if (endpoint === '/api/transactions') {
                    const data = body?.transactions?.[0]?.doOperations?.[0]?.data;
                    attrs = { ...attrs, ...JSON.parse(String(data || '{}')) };
                    return null;
                }
                if (endpoint.startsWith('/api/ui/')) return null;
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });

        const refused = parseResult(await callBlockTool(client, {
            action: 'set_attrs', id: 'block-1', attrs: { 'custom-verification-status': 'evidence-verified', 'custom-verification-evidence': '((verified-source))' },
        }, buildDefaultToolConfig().block, permMgr as never));
        expect(refused.error.message).toContain('须提供 verification');

        attrs = { 'custom-verification-status': 'evidence-verified', 'custom-verification-evidence': '((verified-source))' };
        const clearedEvidence = parseResult(await callBlockTool(client, {
            action: 'set_attrs', id: 'block-1', attrs: { 'custom-verification-evidence': '  ' },
        }, buildDefaultToolConfig().block, permMgr as never));
        expect(clearedEvidence.error.message).toContain('非空 custom-verification-evidence');
        expect(attrs['custom-verification-evidence']).toBe('((verified-source))');

        attrs = { 'custom-verification-status': 'execution-verified' };
        const historical = parseResult(await callBlockTool(client, {
            action: 'set_attrs', id: 'block-1', attrs: { alias: '历史记录别名' },
        }, buildDefaultToolConfig().block, permMgr as never));
        expect(historical.verification).toMatchObject({ status: 'verified' });
        expect(attrs['custom-verification-status']).toBe('execution-verified');
        expect(attrs).not.toHaveProperty('custom-verification-evidence');

        attrs = {};
        const upgrade = (patch: Record<string, string>) => callBlockTool(client, {
            action: 'set_attrs', id: 'block-1', attrs: { 'custom-verification-status': 'execution-verified', ...patch },
        }, buildDefaultToolConfig().block, permMgr as never);
        const executionAttrs = {
            'custom-source-path': '/absolute/source.md', 'custom-verification-evidence': '真实核验依据',
            'custom-knowledge-project-id': 'project-test',
        };
        expect(parseResult(await upgrade(executionAttrs)).error.message).toContain('custom-verification-context');
        expect(parseResult(await upgrade({ ...executionAttrs, 'custom-verification-context': '20261201090000-session' })).success).toBe(true);

        const hubPatch = { 'custom-kb-type': 'project-hub', 'custom-verification-status': 'managed', icon: '1f4da' };
        const setHub = async () => parseResult(await callBlockTool(client, {
            action: 'set_attrs', id: 'block-1', attrs: hubPatch,
        }, buildDefaultToolConfig().block, permMgr as never));
        attrs = {};
        expect((await setHub()).error.message).toContain('文档根块');
        expect(attrs).toEqual({});
        documentRoot = true;
        expect((await setHub()).verification).toMatchObject({ status: 'verified' });
        expect(attrs).toMatchObject(hubPatch);
        expect((await setHub()).success).toBe(true);
        attrs = { icon: '1f4da', 'custom-kb-type': 'navigation', 'custom-verification-status': 'source-checked' };
        const upgradedNavigation = await callBlockTool(client, {
            action: 'set_attrs', id: 'block-1', attrs: { 'custom-verification-status': 'managed' },
        }, buildDefaultToolConfig().block, permMgr as never);
        expect(parseResult(upgradedNavigation).verification).toMatchObject({ status: 'verified' });
        expect(attrs).toEqual({ icon: '1f4da', 'custom-kb-type': 'navigation', 'custom-verification-status': 'managed' });
        attrs = { 'custom-atom-type': 'evidence', 'custom-verification-status': 'evidence-verified' };
        expect((await setHub()).error.message).toContain('evidence-verified -> managed');
        expect(attrs['custom-verification-status']).toBe('evidence-verified');
        documentRoot = false;

        attrs = { 'custom-atom-type': 'summary', 'custom-verification-status': 'managed' };
        const legacyHub = parseResult(await callBlockTool(client, {
            action: 'set_attrs', id: 'block-1', attrs: { memo: '旧中枢接续位置' },
        }, buildDefaultToolConfig().block, permMgr as never));
        expect(legacyHub.success).toBe(true);
        expect(attrs['custom-verification-status']).toBe('managed');
        const changedLegacyType = parseResult(await callBlockTool(client, {
            action: 'set_attrs', id: 'block-1', attrs: { 'custom-atom-type': 'evidence' },
        }, buildDefaultToolConfig().block, permMgr as never));
        expect(changedLegacyType.error.message).toContain('合法的 custom-verification-status');
        expect(attrs['custom-atom-type']).toBe('summary');

        attrs = { 'custom-verification-status': 'execution-verified' };
        const missingEvidence = parseResult(await callBlockTool(client, {
            action: 'set_attrs', id: 'block-1', attrs: { 'custom-verification-status': 'execution-verified' },
        }, buildDefaultToolConfig().block, permMgr as never));
        expect(missingEvidence.error.message).toContain('非空 custom-verification-evidence');

        attrs = { 'custom-verification-status': 'deprecated' };
        const illegalTransition = parseResult(await callBlockTool(client, {
            action: 'set_attrs', id: 'block-1', attrs: { 'custom-verification-status': 'source-checked' },
        }, buildDefaultToolConfig().block, permMgr as never));
        expect(illegalTransition.error.message).toContain('非法知识验证状态迁移');
        const forgedKnowledge = parseResult(await callBlockTool(client, {
            action: 'set_attrs', id: 'block-1', attrs: { 'custom-progress-kind': 'knowledge' },
        }, buildDefaultToolConfig().block, permMgr as never));
        expect(forgedKnowledge.error.message).toContain('只能由 provenance.record_event');
        const nearMiss = parseResult(await callBlockTool(client, {
            action: 'set_attrs', id: 'block-1', attrs: { 'custom-progress-recent-event-id': 'event-1' },
        }, buildDefaultToolConfig().block, permMgr as never));
        expect(nearMiss.error.message).toContain('custom-progress-last-event-id');
        duplicateName = true;
        const duplicate = parseResult(await callBlockTool(client, {
            action: 'set_attrs', id: 'block-1', attrs: { name: 'same-name' },
        }, buildDefaultToolConfig().block, { ...permMgr, getAll: () => ({ 'nb-1': 'rwd' }) } as never));
        expect(duplicate.error.message).toContain('name 与既有可读块冲突');
    });

    it('在一次事务中批量写入并逐块回读属性', async () => {
        const attrs = new Map<string, Record<string, string>>([['block-1', { alias: '旧别名' }], ['block-2', {}]]);
        const transactions: unknown[] = [];
        const client = createMockClient({
            request: vi.fn(async (endpoint: string, body?: Record<string, any>) => {
                if (endpoint === '/api/query/sql') {
                    const id = String(body?.stmt || '').match(/id = '([^']+)'/)?.[1];
                    return id ? [{ id, root_id: 'doc-1', box: 'nb-1', path: '/doc-1.sy', content: id, type: 'p' }] : [];
                }
                if (endpoint === '/api/attr/getBlockAttrs') return attrs.get(String(body?.id)) || {};
                if (endpoint === '/api/transactions') {
                    transactions.push(body);
                    for (const operation of body?.transactions?.[0]?.doOperations || []) {
                        const next = { ...(attrs.get(operation.id) || {}), ...JSON.parse(operation.data) };
                        if (next.alias === '') delete next.alias;
                        attrs.set(operation.id, next);
                    }
                    return null;
                }
                if (endpoint.startsWith('/api/ui/')) return null;
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
        const result = parseResult(await callBlockTool(client, {
            action: 'set_attrs',
            items: [
                { id: 'block-1', attrs: { alias: '', 'custom-progress-last-event-id': 'event-1' } },
                { id: 'block-2', attrs: { 'custom-progress-last-event-id': 'event-1' } },
            ],
        }, buildDefaultToolConfig().block, permMgr as never));
        expect(result).toMatchObject({ success: true, verification: { status: 'verified', itemCount: 2 } });
        expect(result.items).toHaveLength(2);
        expect(transactions).toHaveLength(1);
        expect(attrs.get('block-1')).not.toHaveProperty('alias');
    });

    it('仅在真实引用涵盖两个原子端点时写入显式关系', async () => {
        const relationId = '20260819072537-edge001';
        const fromId = '20260819072537-atom001';
        const toId = '20260819072537-atom002';
        let attrs = {};
        let refs = [toId];
        let relationKind = 'produced-by';
        let fromType = 'evidence';
        let toType = 'recipe';
        let toScope: string | undefined;
        let cycle = false;
        const request = vi.fn(async (endpoint: string, body?: Record<string, any>) => {
            if (endpoint === '/api/query/sql') {
                const stmt = String(body?.stmt);
                if (stmt.includes('), succession(from_id,to_id)')) return cycle ? [{ id: fromId, depth: 2 }] : [];
                if (stmt.includes('atom.value AS atom_type')) return [
                    { id: relationId, box: 'nb-1' },
                    { id: fromId, box: 'nb-1', atom_type: fromType },
                    { id: toId, box: 'nb-1', atom_type: toType, reuse_scope: toScope },
                ];
                if (stmt.includes('SELECT DISTINCT def_block_id')) return refs.map(id => ({ def_block_id: id }));
                if (stmt.includes('FROM attributes source')) return [];
                return [{ id: relationId, root_id: 'doc-1', box: 'nb-1', path: '/doc-1.sy', type: 'p' }];
            }
            if (endpoint === '/api/attr/getBlockAttrs') return attrs;
            if (endpoint === '/api/transactions') {
                attrs = JSON.parse(body?.transactions?.[0]?.doOperations?.[0]?.data);
                return null;
            }
            if (endpoint.startsWith('/api/ui/')) return null;
            throw new Error(`Unexpected endpoint: ${endpoint}`);
        });
        const client = createMockClient({ request });
        const write = async () => parseResult(await callBlockTool(client, {
            action: 'set_attrs', id: relationId,
            attrs: { 'custom-relation-kind': relationKind, 'custom-relation-from-id': fromId, 'custom-relation-to-id': toId },
        }, buildDefaultToolConfig().block, permMgr as never));

        const rejected = await write();
        expect(rejected.error.message).toContain('真实引用尚未确认两个端点');
        expect(request.mock.calls.some(([endpoint]) => endpoint === '/api/transactions')).toBe(false);
        refs = [toId, fromId];
        expect(await write()).toMatchObject({ success: true, verification: { status: 'verified' } });

        relationKind = 'supersedes';
        toType = 'result';
        expect(await write()).toMatchObject({ success: true });
        cycle = true;
        const cyclic = await write();
        expect(cyclic.error.message).toContain('形成循环');
        cycle = false;
        toType = 'decision';
        expect((await write()).error.message).toContain('类型或方向不符');
        relationKind = 'reuses';
        fromType = 'summary';
        toType = 'recipe';
        expect(await write()).toMatchObject({ success: true });
        toScope = 'public-candidate';
        expect((await write()).error.message).toContain('类型或方向不符');
    });

    it('limits batch_kramdown to 20 IDs', () => {
        const variant = BLOCK_VARIANTS.find((item) => item.action === 'batch_kramdown');

        expect(variant?.schema.properties?.ids?.type).toBe('array');
        expect(variant?.schema.properties?.ids?.maxItems).toBe(20);
    });

    it('batch reads kramdown in input order with per-item permission and lookup errors', async () => {
        const ids = ['allowed-a', 'denied', 'missing', 'allowed-b', 'allowed-a'];
        const client = createMockClient({
            request: vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
                if (endpoint === '/api/query/sql') {
                    const stmt = String(body?.stmt ?? '');
                    const id = ids.find((candidate) => stmt.includes(`id = '${candidate}'`));
                    if (!id || id === 'missing') return [];
                    return [{
                        id,
                        root_id: `doc-${id}`,
                        box: id === 'denied' ? 'nb-denied' : 'nb-readable',
                        path: `/doc-${id}.sy`,
                        hpath: `/Doc ${id}`,
                        content: `Doc ${id}`,
                        type: 'p',
                    }];
                }
                if (endpoint === '/api/block/getDocInfo' && body?.id === 'missing') {
                    throw new Error('SiYuan API error: -1 - 未找到 ID 为 [missing] 的内容块');
                }
                if (endpoint === '/api/block/getBlockKramdowns') {
                    expect(body).toEqual({
                        ids: ['allowed-a', 'allowed-b'],
                        mode: 'md',
                    });
                    return {
                        'allowed-a': '\u200BAlpha',
                        'allowed-b': 'Beta',
                    };
                }
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });
        const batchPermMgr = {
            reload: vi.fn(async () => undefined),
            canRead: vi.fn((notebook: string) => notebook !== 'nb-denied'),
            get: vi.fn((notebook: string) => notebook === 'nb-denied' ? 'none' : 'r'),
        };

        const result = await callBlockTool(client, {
            action: 'batch_kramdown',
            ids,
        }, buildDefaultToolConfig().block, batchPermMgr as never);

        expect(parseResult(result)).toEqual({
            items: [
                { id: 'allowed-a', ok: true, kramdown: 'Alpha' },
                {
                    id: 'denied',
                    ok: false,
                    error: {
                        type: 'permission_denied',
                        message: 'Notebook "nb-denied" has permission "none", read access is required.',
                        notebook: 'nb-denied',
                        currentPermission: 'none',
                        requiredPermission: 'read',
                    },
                },
                {
                    id: 'missing',
                    ok: false,
                    error: {
                        type: 'not_found',
                        message: 'Block not found: missing',
                    },
                },
                { id: 'allowed-b', ok: true, kramdown: 'Beta' },
                { id: 'allowed-a', ok: true, kramdown: 'Alpha' },
            ],
            requested: 5,
            succeeded: 3,
            failed: 2,
            partial: true,
        });
        expect(batchPermMgr.reload).toHaveBeenCalledTimes(1);
    });

    it('publishes JSON types for object and array parameters', () => {
        const config = buildDefaultToolConfig();
        const [tool] = listBlockTools(config.block);

        expect(tool.inputSchema.properties.attrs.type).toBe('object');
        expect(tool.inputSchema.properties.attrs.additionalProperties).toEqual({ type: 'string' });
        expect(tool.inputSchema.properties.ids.type).toBe('array');
        expect(tool.inputSchema.properties.ids.items).toEqual({ type: 'string' });
    });

    it('documents insert anchors inside each block item', () => {
        const config = buildDefaultToolConfig();
        const [tool] = listBlockTools(config.block);
        const insertSchema = (tool.inputSchema['x-sisyphus-actionSchemas'] as Array<{ properties?: Record<string, any> }>)
            .find((schema) => schema.properties?.action?.const === 'insert');
        const properties = insertSchema?.properties as Record<string, unknown>;
        const batchInsertBlocks = properties.blocks as Record<string, unknown>;

        expect(batchInsertBlocks.description).toContain('top-level');
    });

    it('converts plain DOM block references and tags before block update', async () => {
        const client = createBlockReplaceClient();

        const result = await callBlockTool(client, {
            action: 'update',
            id: 'block-1',
            dataType: 'dom',
            data: '<div data-node-id="block-1" data-type="NodeParagraph">See ((20260508123456-abcdefg \'完整标题\')) and #测试标签#</div>',
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(parseResult(result)).toMatchObject({ success: true, id: 'block-1', dataType: 'dom' });
        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1',
            dataType: 'dom',
            data: '<div data-node-id="block-1" data-type="NodeParagraph">See <span data-type="block-ref" data-subtype="s" data-id="20260508123456-abcdefg">完整标题</span> and <span data-type="tag">测试标签</span></div>',
        });
    });

    it('preserves semantic IAL attributes during single block update without restoring id or updated', async () => {
        const attrs = {
            id: 'block-1',
            updated: '20260821090000',
            name: 'sample-provenance-gap',
            alias: '样本来源缺口,样本追溯',
            'custom-topic': 'water-commodification',
            icon: '1f50d',
        };
        const client = createBlockReplaceClient('旧正文\n{: id="block-1"}', undefined, attrs);

        const result = await callBlockTool(client, {
            action: 'update',
            id: 'block-1',
            dataType: 'markdown',
            data: '新正文',
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(parseResult(result)).toMatchObject({
            success: true,
            attributesPreserved: true,
            preservedAttributeCount: 4,
        });
        expect(client.request).toHaveBeenCalledWith('/api/attr/setBlockAttrs', {
            id: 'block-1',
            attrs: {
                name: 'sample-provenance-gap',
                alias: '样本来源缺口,样本追溯',
                'custom-topic': 'water-commodification',
                icon: '1f50d',
            },
        });
    });

    it('preserves semantic IAL attributes during batch block update', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string, body?: Record<string, any>) => {
                if (endpoint === '/api/query/sql') {
                    const stmt = String(body?.stmt ?? '');
                    const id = stmt.includes('block-2') ? 'block-2' : 'block-1';
                    return [{ id, root_id: 'doc-1', box: 'nb-1', path: '/doc-1.sy', hpath: '/Doc 1', content: id, type: 'p' }];
                }
                if (endpoint === '/api/attr/batchGetBlockAttrs') {
                    return {
                        'block-1': { id: 'block-1', updated: '1', name: 'atom-one' },
                        'block-2': { id: 'block-2', updated: '2', alias: '原子二', 'custom-scope': 'test' },
                    };
                }
                if (endpoint === '/api/attr/getBlockAttrs') return {};
                if (endpoint === '/api/block/batchUpdateBlock') return [{ doOperations: [] }];
                if (endpoint === '/api/attr/batchSetBlockAttrs') return null;
                if (endpoint.startsWith('/api/ui/')) return null;
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });

        const result = await callBlockTool(client, {
            action: 'update',
            items: [
                { id: 'block-1', dataType: 'markdown', data: '正文一' },
                { id: 'block-2', dataType: 'markdown', data: '正文二' },
            ],
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(parseResult(result)).toMatchObject({
            success: true,
            count: 2,
            attributesPreserved: true,
            preservedAttributeCount: 3,
        });
        expect(client.request).toHaveBeenCalledWith('/api/attr/batchSetBlockAttrs', {
            blockAttrs: [
                { id: 'block-1', attrs: { name: 'atom-one' } },
                { id: 'block-2', attrs: { alias: '原子二', 'custom-scope': 'test' } },
            ],
        });
    });

    it('expands naked block references before markdown block update', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
                if (endpoint === '/api/query/sql') {
                    return [{
                        id: body?.id ?? 'block-1',
                        root_id: 'doc-1',
                        box: 'nb-1',
                        path: '/doc-1.sy',
                        hpath: '/Doc 1',
                        content: 'Doc 1',
                        type: 'p',
                    }];
                }
                if (endpoint === '/api/block/getBlockKramdown' && body?.id === '20260508123456-abcdefg') {
                    return { id: body.id, kramdown: '完整标题\n{: id="20260508123456-abcdefg"}' };
                }
                if (endpoint === '/api/block/updateBlock') return { updated: true };
                if (endpoint.startsWith('/api/ui/')) return null;
                return null;
            }),
        });

        const result = await callBlockTool(client, {
            action: 'update',
            id: 'block-1',
            dataType: 'markdown',
            data: 'See ((20260508123456-abcdefg))',
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(result.isError).toBeUndefined();
        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1',
            dataType: 'markdown',
            data: "See ((20260508123456-abcdefg '完整标题'))",
        });
    });

    it('falls back to the id as anchor when a naked block reference cannot be resolved during append', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
                if (endpoint === '/api/query/sql') {
                    return [{
                        id: body?.id ?? 'block-1',
                        root_id: 'doc-1',
                        box: 'nb-1',
                        path: '/doc-1.sy',
                        hpath: '/Doc 1',
                        content: 'Doc 1',
                        type: 'p',
                    }];
                }
                if (endpoint === '/api/block/getBlockKramdown' && body?.id === '20250321001215-j3k2u2v') {
                    throw new Error('missing block');
                }
                if (endpoint === '/api/block/getBlockInfo' && body?.id === '20250321001215-j3k2u2v') {
                    throw new Error('missing block');
                }
                if (endpoint === '/api/block/appendBlock') return [{ doOperations: [{ id: 'new-block', parentID: 'block-1' }] }];
                if (endpoint.startsWith('/api/ui/')) return null;
                return null;
            }),
        });

        const result = await callBlockTool(client, {
            action: 'append',
            parentID: 'block-1',
            dataType: 'markdown',
            data: 'See ((20250321001215-j3k2u2v))',
        }, buildDefaultToolConfig().block, permMgr as never);
        const parsed = parseResult(result);

        expect(result.isError).toBeUndefined();
        expect(parsed.warning).toBe('Some naked block references used the block ID as fallback anchor text.');
        expect(parsed.hint).toContain('fallback anchor text');
        expect(client.request).toHaveBeenCalledWith('/api/block/appendBlock', {
            dataType: 'markdown',
            data: "See ((20250321001215-j3k2u2v '20250321001215-j3k2u2v'))",
            parentID: 'block-1',
        });
    });

    it('标题作为追加父块时返回可执行的同级插入指引', async () => {
        const client = createBlockReplaceClient('# 标题', '<div data-node-id="block-1" data-type="NodeHeading">标题</div>');
        const result = await callBlockTool(client, {
            action: 'append', parentID: 'block-1', dataType: 'markdown', data: '新段落',
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(result.isError).toBe(true);
        expect(parseResult(result).error).toMatchObject({ code: 'append_parent_is_heading', blockId: 'block-1' });
        expect(result.content[0].text).toContain('previousID');
        expect(client.request).not.toHaveBeenCalledWith('/api/block/appendBlock', expect.anything());
    });

    it('allows siyuan block links during markdown block update with a hint', async () => {
        const client = createBlockReplaceClient();

        const result = await callBlockTool(client, {
            action: 'update',
            id: 'block-1',
            dataType: 'markdown',
            data: '[目标](siyuan://blocks/20260508123456-abcdefg)',
        }, buildDefaultToolConfig().block, permMgr as never);
        const parsed = parseResult(result);

        expect(result.isError).toBeUndefined();
        expect(parsed).toMatchObject({
            success: true,
            warning: 'siyuan://blocks Markdown links create mentions, not backlinks.',
        });
        expect(parsed.hint).toContain('mentions, not backlinks');
        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1',
            dataType: 'markdown',
            data: '[目标](siyuan://blocks/20260508123456-abcdefg)',
        });
    });

    it('allows updating an attribute-view block but returns av tool guidance', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
                if (endpoint === '/api/query/sql') {
                    return [{
                        id: body?.id ?? 'av-block-1',
                        root_id: 'doc-1',
                        box: 'nb-1',
                        path: '/doc-1.sy',
                        hpath: '/Doc 1',
                        content: 'Doc 1',
                        type: 'av',
                    }];
                }
                if (endpoint === '/api/block/updateBlock') return { updated: true };
                if (endpoint.startsWith('/api/ui/')) return null;
                return null;
            }),
        });

        const result = await callBlockTool(client, {
            action: 'update',
            id: 'av-block-1',
            dataType: 'markdown',
            data: '降级为普通文本',
        }, buildDefaultToolConfig().block, permMgr as never);
        const parsed = parseResult(result);

        expect(parsed).toMatchObject({
            success: true,
            id: 'av-block-1',
            databaseBlock: true,
        });
        expect(parsed.warning).toContain('use av');
        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'av-block-1',
            dataType: 'markdown',
            data: '降级为普通文本',
        });
    });

    it('replaces the first exact match inside one block', async () => {
        const client = createBlockReplaceClient();

        const result = await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: { old: 'budget', new: 'forecast' },
        }, buildDefaultToolConfig().block, permMgr as never);
        const parsed = parseResult(result);

        expect(parsed).toMatchObject({
            success: true,
            action: 'replace',
            id: 'block-1',
            changed: true,
            editsApplied: 1,
            replacements: [{ index: 1, replaced: 1, replace_all: false }],
        });
        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1',
            dataType: 'dom',
            data: '<div data-node-id="block-1" data-type="NodeParagraph">alpha<br>forecast line<br>budget tail</div>',
        });
    });

    it('跨原生行内代码精确替换并保留节点属性', async () => {
        const client = createBlockReplaceClient('📌 版本 `v0.23.3` 待更新',
            '<div data-node-id="block-1" data-type="NodeParagraph">📌 版本 \u200b<span data-type="code" class="保留">\u2060v0.23.3</span>\u200b 待更新</div>');
        const result = await callBlockTool(client, {
            action: 'replace', id: 'block-1', edit: { old: '版本 `v0.23.3` 待更新', new: '版本 `v0.24.0` 已更新' },
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(parseResult(result)).toMatchObject({ changed: true });
        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1', dataType: 'dom',
            data: '<div data-node-id="block-1" data-type="NodeParagraph">📌 版本 <span data-type="code" class="保留">\u2060v0.24.0</span> 已更新</div>',
        });
    });

    it('表格补丁保留静态锚并核对动态锚的规范化回读', async () => {
        const id = '20261201100000-table00';
        const target = '20261201100000-target0';
        const dynamic = `<span data-type="block-ref" data-subtype="d" data-id="${target}">别名</span>`;
        const fixed = `<span data-type="block-ref" data-subtype="s" data-id="${target}">固定词</span>`;
        const table = (value: string) => `<div data-node-id="${id}" data-type="NodeTable"><table><thead><tr><th>标题</th></tr></thead><tbody><tr><td>${value}</td></tr></tbody></table></div>`;
        let current = table('原文');
        const client = createMockClient({ request: async (endpoint: string, body: Record<string, string>) => {
            if (endpoint.endsWith('/sql')) return [{ id, root_id: 'doc-1', box: 'nb-1', path: '/doc-1.sy' }];
            if (endpoint.endsWith('/getBlockDOM')) return { dom: current };
            if (endpoint.endsWith('/spinBlockDOM')) {
                expect(body.dom).toContain(`((${target} &quot;固定词&quot;))`);
                return { dom: table(dynamic + fixed) };
            }
            if (endpoint.endsWith('/updateBlock')) current = body.data.replace('>别名<', '>目标名称<');
            if (endpoint.endsWith('/getBlockAttrs')) return {};
            return null;
        } });
        const args = { action: 'patch_table', id, updateCells: [{ rowIndex: 1, col: 1, value: `((${target} '别名'))((${target} "固定词"))` }] };
        const preview = await readBlockPatchTableState(client, permMgr as never, { ...args, validateOnly: true });
        expect(preview.summary).toMatchObject({ tablePatch: { willCanonicalizeRefs: true } });
        const result = await callBlockTool(client, args, buildDefaultToolConfig().block, permMgr as never);
        expect(parseResult(result)).toMatchObject({ verified: true,
            canonicalizedDiff: [{ rowIndex: 1, col: 1, rules: ['dynamic-reference-anchor'] }] });
        expect(current).toContain(fixed);
    });

    it('supports sequential block replacements with replace_all', async () => {
        const client = createBlockReplaceClient('foo\nbaz\nbaz');

        const result = await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: [
                { old: 'foo', new: 'bar' },
                { old: 'baz', new: 'qux', replace_all: true },
            ],
        }, buildDefaultToolConfig().block, permMgr as never);
        const parsed = parseResult(result);

        expect(parsed.replacements).toEqual([
            { index: 1, replaced: 1, replace_all: false },
            { index: 2, replaced: 2, replace_all: true },
        ]);
        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1',
            dataType: 'dom',
            data: '<div data-node-id="block-1" data-type="NodeParagraph">bar<br>qux<br>qux</div>',
        });
    });

    it('fails block replace when an edit does not match any text', async () => {
        const client = createBlockReplaceClient();

        const result = await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: { old: 'missing', new: 'new text' },
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('block.replace edit #1 did not match any text');
        expect(result.content[0].text).toContain('only searches the content body of the single block');
        expect(client.request).not.toHaveBeenCalledWith('/api/block/updateBlock', expect.anything());
    });

    it('writes block references and tags through DOM spans during block replace', async () => {
        const client = createBlockReplaceClient(
            "引用 ((20260609192804-xrabk3d '目标标题')) old #tag#\n{: id=\"block-1\"}",
            '<div data-node-id="block-1" data-type="NodeParagraph">引用 <span data-type="block-ref" data-subtype="s" data-id="20260609192804-xrabk3d">目标标题</span> old <span data-type="tag">#tag#</span></div>',
        );

        await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: { old: 'old', new: 'new' },
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1',
            dataType: 'dom',
            data: '<div data-node-id="block-1" data-type="NodeParagraph">引用 <span data-type="block-ref" data-subtype="s" data-id="20260609192804-xrabk3d">目标标题</span> new <span data-type="tag">#tag#</span></div>',
        });
    });

    it('replaces a full paragraph containing a block reference', async () => {
        const client = createBlockReplaceClient(
            '引用 ((20260609201939-1qvlh19 "测试笔记本")) 完成\n{: id="block-1"}',
            '<div data-node-id="block-1" data-type="NodeParagraph">引用 <span data-type="block-ref" data-subtype="s" data-id="20260609201939-1qvlh19"><span>测试笔记本</span></span> 完成</div>',
        );

        await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: {
                old: '引用 ((20260609201939-1qvlh19 "测试笔记本")) 完成',
                new: '替换后的普通文本',
            },
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1',
            dataType: 'markdown',
            data: '替换后的普通文本',
        });
    });

    it('原始替换跨行内公式和代码，保留块属性并标陈实质改动', async () => {
        const first = '计算 $x^2$ 使用 `fit`。';
        const attrs = { 'custom-verification-status': 'execution-verified', name: 'fit-proof' };
        const client = createBlockReplaceClient(first + '\n{: id="block-1"}', undefined, attrs);
        const invoke = (next: string) => callBlockTool(client, {
            action: 'replace', id: 'block-1', mode: 'kramdown_raw', editKind: 'editorial', edit: { old: first, new: next },
        }, buildDefaultToolConfig().block, permMgr as never);
        expect(parseResult(await invoke('计算 $x^2$ 使用 `fit`！')).success).toBe(true);
        expect(client.request).not.toHaveBeenCalledWith('/api/attr/setBlockAttrs',
            expect.objectContaining({ attrs: { 'custom-verification-stale': 'true' } }));
        expect(parseResult(await invoke('计算 $x^3$ 使用 `fit2`。')).success).toBe(true);
        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1', dataType: 'markdown', data: '计算 $x^3$ 使用 `fit2`。',
        });
        expect(client.request).toHaveBeenCalledWith('/api/attr/setBlockAttrs', {
            id: 'block-1', attrs: { ...attrs, 'custom-verification-stale': 'true' },
        });
    });

    it('replaces a full paragraph containing a tag', async () => {
        const client = createBlockReplaceClient(
            '这是一段 #测试标签# 内容\n{: id="block-1"}',
            '<div data-node-id="block-1" data-type="NodeParagraph">这是一段 <span data-type="tag">测试标签</span> 内容</div>',
        );

        await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: { old: '这是一段 #测试标签# 内容', new: '替换后的普通文本' },
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1',
            dataType: 'markdown',
            data: '替换后的普通文本',
        });
    });

    it('replaces protected inline spans when SiYuan DOM data-type has multiple tokens', async () => {
        const client = createBlockReplaceClient(
            '引用 ((20260609201939-1qvlh19 "测试笔记本")) 和 #测试标签#\n{: id="block-1"}',
            '<div data-node-id="block-1" data-type="NodeParagraph">引用 <span data-type="block-ref a" data-subtype="s" data-id="20260609201939-1qvlh19"><span>测试笔记本</span></span> 和 <span data-type="tag strong">测试标签</span></div>',
        );

        await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: {
                old: '引用 ((20260609201939-1qvlh19 "测试笔记本")) 和 #测试标签#',
                new: '替换后的普通文本',
            },
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1',
            dataType: 'markdown',
            data: '替换后的普通文本',
        });
    });

    it('replaces a whole tag token with plain text', async () => {
        const client = createBlockReplaceClient(
            '这是一段 #测试标签# 内容\n{: id="block-1"}',
            '<div data-node-id="block-1" data-type="NodeParagraph">这是一段 <span data-type="tag">测试标签</span> 内容</div>',
        );

        await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: { old: '#测试标签#', new: '普通文本' },
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1',
            dataType: 'markdown',
            data: '这是一段 普通文本 内容',
        });
    });

    it('replaces tags when SiYuan DOM inserts zero-width characters around tag text', async () => {
        const client = createBlockReplaceClient(
            '这是一段 #测试标签# 内容\n{: id="block-1"}',
            '<div data-node-id="block-1" data-type="NodeParagraph">这是一段 <span data-type="tag">#\u200B测试标签#\u200B</span> 内容\u200B</div>',
        );

        await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: { old: '#测试标签#', new: '普通文本' },
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1',
            dataType: 'markdown',
            data: '这是一段 普通文本 内容',
        });
    });

    it('preserves existing inline formatting during block replace', async () => {
        const client = createBlockReplaceClient(
            'alpha **old** tail\n{: id="block-1"}',
            '<div data-node-id="block-1" data-type="NodeParagraph">alpha <strong>old</strong> tail</div>',
        );

        await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: { old: 'old', new: 'new' },
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1',
            dataType: 'dom',
            data: '<div data-node-id="block-1" data-type="NodeParagraph">alpha <strong>new</strong> tail</div>',
        });
    });

    it('explains that bold formatting markers are not DOM logical text during block replace', async () => {
        const client = createBlockReplaceClient(
            'alpha **w_natcs** tail\n{: id="block-1"}',
            '<div data-node-id="block-1" data-type="NodeParagraph">alpha <strong>w_natcs</strong> tail</div>',
        );

        const result = await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: { old: '**w_natcs**', new: '**w_natcs_new**' },
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(result.isError).toBe(true);
        const message = parseResult(result).error.message;
        expect(message).toContain('Remove Markdown style delimiters');
        expect(message).toContain('old="w_natcs"');
        expect(message).toContain('preserves existing IAL attributes');
    });

    it('allows footnote-style references during block replace with a hint', async () => {
        const client = createBlockReplaceClient('old [^1]\n{: id="block-1"}');

        const result = await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: { old: 'old', new: 'new' },
        }, buildDefaultToolConfig().block, permMgr as never);
        const parsed = parseResult(result);

        expect(result.isError).toBeUndefined();
        expect(parsed.warning).toBe('Footnote-style references create footnotes or note markers, not backlinks.');
        expect(parsed.hint).toContain('not SiYuan backlinks');
        expect(client.request).toHaveBeenCalledWith('/api/block/updateBlock', {
            id: 'block-1',
            dataType: 'dom',
            data: '<div data-node-id="block-1" data-type="NodeParagraph">new [^1]</div>',
        });
    });

    it('denies block replacements when notebook permission is read-only', async () => {
        const client = createBlockReplaceClient();
        const readonlyPermMgr = {
            ...permMgr,
            canWrite: () => false,
            get: () => 'r',
        };

        const result = await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: { old: 'budget', new: 'forecast' },
        }, buildDefaultToolConfig().block, readonlyPermMgr as never);
        const parsed = parseResult(result);

        expect(result.isError).toBe(true);
        expect(parsed.error).toMatchObject({
            type: 'permission_denied',
            current_permission: 'r',
            required_permission: 'write',
        });
        expect(client.request).not.toHaveBeenCalledWith('/api/block/getBlockKramdown', expect.anything());
        expect(client.request).not.toHaveBeenCalledWith('/api/block/updateBlock', expect.anything());
    });

    it('skips block update and refresh when replacement output is unchanged', async () => {
        const client = createBlockReplaceClient('same text');

        const result = await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: { old: 'same', new: 'same' },
        }, buildDefaultToolConfig().block, permMgr as never);
        const parsed = parseResult(result);

        expect(parsed).toMatchObject({ success: true, changed: false, editsApplied: 1 });
        expect(client.request).not.toHaveBeenCalledWith('/api/block/updateBlock', expect.anything());
        expect(client.request).not.toHaveBeenCalledWith('/api/ui/reloadProtyle', expect.anything(), expect.anything());
    });

    it('reloads the owning document after block replace changes content', async () => {
        const client = createBlockReplaceClient();

        const result = await callBlockTool(client, {
            action: 'replace',
            id: 'block-1',
            edit: { old: 'budget', new: 'forecast' },
        }, buildDefaultToolConfig().block, permMgr as never);
        const parsed = parseResult(result);

        expect(parsed.uiRefresh.operations).toEqual([{ type: 'reloadProtyle', id: 'doc-1' }]);
        expect(client.request).toHaveBeenCalledWith('/api/ui/reloadProtyle', { id: 'doc-1' }, { timeoutMs: 1500 });
    });

    it('rejects batched insert when any block is missing parentID, previousID, and nextID', async () => {
        const client = createMockClient();

        const result = await callBlockTool(client, {
            action: 'insert',
            blocks: [
                { dataType: 'markdown', data: 'valid', parentID: 'doc-1' },
                { dataType: 'markdown', data: 'invalid' },
            ],
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(parseResult(result)).toEqual({
            error: {
                type: 'validation_error',
                message: 'Invalid arguments for block(action="insert").',
                tool: 'block',
                action: 'insert',
                hint: 'Provide nextID, previousID, or parentID.',
                fields: [{
                    path: 'blocks[1].previousID',
                    message: 'Provide nextID, previousID, or parentID for each block, or set a top-level parentID/previousID/nextID.',
                }],
            },
        });
        expect(client.request).not.toHaveBeenCalled();
    });

    it('inherits a top-level parentID for every batched insert item', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string, body: unknown) => {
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
                if (endpoint === '/api/block/batchInsertBlock') {
                    expect(body).toEqual({
                        blocks: [
                            { dataType: 'markdown', data: 'Block A', parentID: 'doc-1' },
                            { dataType: 'markdown', data: 'Block B', parentID: 'doc-1' },
                        ],
                    });
                    return [{
                        doOperations: [
                            { action: 'insert', id: 'block-a', parentID: 'doc-1' },
                            { action: 'insert', id: 'block-b', parentID: 'doc-1' },
                        ],
                        undoOperations: [],
                    }];
                }
                if (endpoint === '/api/ui/reloadProtyle') {
                    expect(body).toEqual({ id: 'doc-1' });
                    return null;
                }
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });

        const result = await callBlockTool(client, {
            action: 'insert',
            parentID: 'doc-1',
            blocks: [
                { dataType: 'markdown', data: 'Block A' },
                { dataType: 'markdown', data: 'Block B' },
            ],
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(parseResult(result)).toEqual({
            success: true,
            action: 'insert',
            count: 2,
            createdBlockIDs: ['block-a', 'block-b'],
            transactions: [{
                doOperations: [
                    { action: 'insert', id: 'block-a', parentID: 'doc-1' },
                    { action: 'insert', id: 'block-b', parentID: 'doc-1' },
                ],
                undoOperations: [],
            }],
            uiRefresh: {
                applied: true,
                operations: [{ type: 'reloadProtyle', id: 'doc-1' }],
            },
        });
    });

    it('fails batched insert when SiYuan returns a no-op transaction payload', async () => {
        const client = createMockClient({
            request: vi.fn(async (endpoint: string) => {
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
                if (endpoint === '/api/block/batchInsertBlock') {
                    return [{
                        doOperations: [
                            { action: 'insert', id: '', parentID: '', rootID: '' },
                        ],
                        undoOperations: [],
                    }];
                }
                if (endpoint === '/api/ui/reloadProtyle') {
                    throw new Error('reloadProtyle should not be called for a failed insert');
                }
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });

        const result = await callBlockTool(client, {
            action: 'insert',
            blocks: [
                { dataType: 'markdown', data: 'Block A', parentID: 'doc-1' },
            ],
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(parseResult(result)).toEqual({
            error: {
                type: 'api_error',
                tool: 'block',
                action: 'insert',
                reason: 'empty_transaction_result',
                message: 'SiYuan accepted insert for 1 block(s), but returned no created block IDs.',
                hint: 'Check that each item includes nextID, previousID, or parentID, or provide one batch-level parentID/previousID/nextID, then retry. MCP now rejects no-op insert responses instead of reporting success.',
                transactions: [{
                    doOperations: [
                        { action: 'insert', id: '', parentID: '', rootID: '' },
                    ],
                    undoOperations: [],
                }],
            },
        });
    });

    it('accepts batch ids in final order and calls SiYuan from last to first internally', async () => {
        const moveCalls: Array<Record<string, unknown>> = [];
        const client = createMockClient({
            request: vi.fn(async (endpoint: string, body?: Record<string, unknown>) => {
                if (endpoint === '/api/query/sql') {
                    return [{
                        id: body?.id ?? 'block-1',
                        root_id: 'doc-1',
                        box: 'nb-1',
                        path: '/doc-1.sy',
                        hpath: '/Doc 1',
                        content: 'Doc 1',
                        type: 'p',
                    }];
                }
                if (endpoint === '/api/block/moveBlock') {
                    moveCalls.push(body ?? {});
                    return { moved: true };
                }
                if (endpoint === '/api/ui/reloadProtyle') return null;
                throw new Error(`Unexpected endpoint: ${endpoint}`);
            }),
        });

        const result = await callBlockTool(client, {
            action: 'move',
            ids: ['block-a', 'block-b', 'block-c'],
            parentID: 'doc-1',
        }, buildDefaultToolConfig().block, permMgr as never);

        expect(parseResult(result)).toMatchObject({
            success: true,
            ids: ['block-a', 'block-b', 'block-c'],
            finalOrder: ['block-a', 'block-b', 'block-c'],
            apiCallOrder: ['block-c', 'block-b', 'block-a'],
            count: 3,
            parentID: 'doc-1',
        });
        expect(moveCalls.map((call) => call.id)).toEqual(['block-c', 'block-b', 'block-a']);
    });
});
