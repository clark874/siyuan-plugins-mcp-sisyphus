import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

import { TOOL_CATEGORIES, resetToolConfigWarningStateForTests } from '@/core/config';
import {
    MCP_APPS_EXTENSION_ID,
    MCP_APP_MIME_TYPE,
    MCP_APP_RESOURCE_URIS,
    TIMELINE_APP_ACTION_TOOL_NAME,
    TIMELINE_APP_TOOL_NAME,
} from '@/core/mcp-apps';
import { createSiYuanServer, getMcpServerHelpText } from '@/core/server';

const jsonResponse = (payload: unknown): Response => ({
    ok: true,
    text: async () => JSON.stringify(payload),
    json: async () => payload,
} as Response);

describe('MCP 服务集成', () => {
    let client: Client;
    let storedFiles: Record<string, string>;

    beforeEach(async () => {
        resetToolConfigWarningStateForTests();
        process.env.SIYUAN_TOKEN = 'test-token';
        storedFiles = {
            '/data/storage/petal/siyuan-plugins-mcp-sisyphus/notebookPermissions': '{}',
            '/data/storage/petal/siyuan-plugins-mcp-sisyphus/mcpToolsConfig': '',
        };
        global.fetch = vi.fn(async (url, init) => {
            const urlStr = String(url);
            if (urlStr.includes('/api/file/getFile')) {
                const body = init?.body ? JSON.parse(String(init.body)) as { path?: string } : {};
                return { ok: true, text: async () => storedFiles[body.path ?? ''] ?? '' } as Response;
            }
            if (urlStr.includes('/api/file/putFile')) {
                const formData = init?.body as FormData;
                const filePath = String(formData.get('path') ?? '');
                const file = formData.get('file');
                storedFiles[filePath] = file instanceof File ? await file.text() : String(file ?? '');
                return jsonResponse({ code: 0, msg: 'success', data: null });
            }
            if (urlStr.includes('/api/system/version')) {
                return jsonResponse({ code: 0, msg: 'success', data: '3.8.4' });
            }
            return jsonResponse({ code: 0, msg: 'success', data: {} });
        });

        const server = await createSiYuanServer({ transportMode: 'http' });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        client = new Client({ name: 'test-client', version: '1.0.0' });
        await client.connect(clientTransport);
    });

    afterEach(async () => {
        await client.close();
        delete process.env.SIYUAN_TOKEN;
        delete process.env.SIYUAN_MCP_SKILLS_EXTENSION;
    });

    it('帮助文本保留两种传输方式', () => {
        const help = getMcpServerHelpText();
        expect(help).toContain('node mcp-server.cjs');
        expect(help).toContain('--http');
        expect(help).toContain('SIYUAN_MCP_TRANSPORT=http');
    });

    it('只列出十三个聚合工具并可调用保留动作', async () => {
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name)).toEqual(TOOL_CATEGORIES);
        expect(tools.map((tool) => tool.name)).not.toEqual(expect.arrayContaining(['mascot', 'feedback', 'flashcard']));
        for (const tool of tools) {
            expect(tool.inputSchema.properties?.action).toBeDefined();
            expect(tool.description).toEqual(expect.any(String));
        }

        const result = await client.callTool({ name: 'system', arguments: { action: 'get_version' } });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toEqual(expect.objectContaining({ version: '3.8.4' }));
    });

    it('新会话按任务发现并通过资源或工具读取同一份工作流指南', async () => {
        const bootstrap = await client.callTool({ name: 'system', arguments: { action: 'bootstrap' } });
        expect(bootstrap.isError).not.toBe(true);
        const { workflowRoutes: routes } = bootstrap.structuredContent as { workflowRoutes: Array<{ id: string; uri: string; intent: string }> };
        expect(routes.length).toBeLessThanOrEqual(8);
        const { resources } = await client.listResources();
        expect(resources.filter(({ uri }) => uri.startsWith('siyuan://playbooks/')).map(({ uri }) => uri))
            .toEqual(routes.map(({ uri }) => uri));
        const route = routes.find(({ intent }) => intent.includes('先查内库先例'));
        expect(route).toMatchObject({ id: 'prior-art-gate', uri: 'siyuan://playbooks/prior-art-gate' });
        const uri = route!.uri;
        const resource = await client.readResource({ uri });
        const guide = await client.callTool({ name: 'system', arguments: { action: 'bootstrap', playbook: route!.id } });
        expect(guide.structuredContent).toMatchObject({
            playbook: { id: route!.id, uri },
            markdown: expect.stringContaining('search.knowledge(retrievalMode="prior_art")'),
        });
        expect(resource.contents[0]).toMatchObject({ uri, text: (guide.structuredContent as { markdown: string }).markdown });
    });

    it('按 UTF-8 字节预算返回同一份省略回执', async () => {
        const args = { action: 'changelog', limit: 50, includeRaw: true };
        const full = await client.callTool({ name: 'system', arguments: args });
        const result = await client.callTool({ name: 'system', arguments: { ...args, maxBytes: 2048 } });
        const payload = result.structuredContent as { truncated: boolean; responseBudget: { originalBytes: number } };
        const item = result.content[0];
        if (item.type !== 'text') throw new Error('需要文本回执');
        expect(payload).toMatchObject({ truncated: true, responseBudget: { maxBytes: 2048 } });
        expect(payload.responseBudget.originalBytes).toBeGreaterThanOrEqual(Buffer.byteLength(JSON.stringify(full.structuredContent)));
        expect(Buffer.byteLength(item.text)).toBeLessThanOrEqual(2048);
        expect(JSON.parse(item.text)).toEqual(payload);
    });

    it('拒绝多余参数并在成功时回显收到的参数名', async () => {
        const result = await client.callTool({ name: 'system', arguments: { action: 'get-version' } });
        expect(result.structuredContent).toMatchObject({ version: '3.8.4', receivedParams: ['action'] });
        const rejected = await client.callTool({ name: 'system', arguments: { action: 'get_version', undocumented: true } });
        expect(rejected.isError).toBe(true);
        expect(rejected.structuredContent).toMatchObject({ error: { type: 'validation_error', fields: [
            { path: '', message: 'Unexpected field(s): undocumented.' },
        ] } });
    });

    it('完整传递带前导零的写入编号，拒绝截短值且提供恢复指引', async () => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(0x01a22f2d0d71);
        const args = { action: 'prepend', parentID: '20260821000000-parent1', dataType: 'markdown', data: '正文' };
        try {
            const preflight = await client.callTool({ name: 'block', arguments: { ...args, validateOnly: true } });
            const id = (preflight.structuredContent as { issuedRequestId?: string })?.issuedRequestId;
            expect(id).toMatch(/^01a22f2d-0d71-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
            expect(preflight.content[0]).toMatchObject({ text: expect.stringContaining(JSON.stringify(id)) });

            const missing = await client.callTool({ name: 'block', arguments: args });
            const issued = (missing.structuredContent as { error?: { issuedRequestId?: string } })?.error?.issuedRequestId;
            expect(issued).toMatch(/^01a22f2d-0d71-/);
            expect(missing.content[0]).toMatchObject({ text: expect.stringContaining(JSON.stringify(issued)) });

            const requestId = String(id).replace('-0d71-', '-d71-');
            const rejected = await client.callTool({ name: 'block', arguments: { ...args, requestId } });
            expect(rejected.structuredContent).toMatchObject({ writeExecuted: false, error: {
                code: 'invalid_request_id', message: expect.stringContaining('原样回传 issuedRequestId'),
            } });
        } finally {
            clock.mockRestore();
        }
    });

    it('协商 MCP Apps 后只提供时间线界面', async () => {
        const server = await createSiYuanServer();
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        const appsClient = new Client(
            { name: 'apps-client', version: '1.0.0' },
            { capabilities: { extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } } },
        );
        await appsClient.connect(clientTransport);

        const { tools } = await appsClient.listTools();
        const launcher = tools.find((tool) => tool.name === TIMELINE_APP_TOOL_NAME) as any;
        const actionTool = tools.find((tool) => tool.name === TIMELINE_APP_ACTION_TOOL_NAME) as any;
        expect(launcher?._meta?.ui?.resourceUri).toBe(MCP_APP_RESOURCE_URIS.timeline);
        expect(actionTool?.inputSchema?.properties?.action?.enum).toEqual([
            'list_nodes', 'create_node', 'compare_node', 'help',
        ]);
        expect(JSON.stringify(tools)).not.toMatch(/flashcard|mascot|shop|feedback/);

        const resource = await appsClient.readResource({ uri: MCP_APP_RESOURCE_URIS.timeline });
        expect(resource.contents[0]).toEqual(expect.objectContaining({
            uri: MCP_APP_RESOURCE_URIS.timeline,
            mimeType: MCP_APP_MIME_TYPE,
            text: expect.stringContaining('SiYuan MCP App'),
        }));
        await appsClient.close();
    });

    it('拒绝已经删除的工具', async () => {
        const result = await client.callTool({ name: 'feedback', arguments: { action: 'submit' } });
        expect(result.isError).toBe(true);
        expect(result.content.find((item) => item.type === 'text')?.text).toContain('Unknown tool');
    });
});
