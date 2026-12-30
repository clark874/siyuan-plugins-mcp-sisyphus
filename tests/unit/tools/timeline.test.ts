import { describe, expect, it, vi } from 'vitest';

import { TIMELINE_ACTIONS, buildDefaultToolConfig } from '@/core/config';
import { WriteSafetyCoordinator } from '@/core/write-safety-coordinator';
import { createTimelineNode } from '@/shared/timeline-service';
import { callSystemTool } from '@/tools/system';
import { callTimelineTool, listTimelineTools } from '@/tools/timeline';
import { createMockClient } from '../../helpers/mock-client';
import { createMockPermissionManager } from '../../helpers/mock-permissions';
import { parseResult } from '../../helpers/parse-result';

const DOC_ID = '20260805200000-abcdefg';
const OTHER_DOC_ID = '20260805200000-abcdefh';

describe('timeline 工具', () => {
    it('只暴露列出、创建和比较动作', () => {
        const [tool] = listTimelineTools(buildDefaultToolConfig().timeline);
        expect(tool.inputSchema.properties.action.enum).toEqual([...TIMELINE_ACTIONS, 'help']);
        expect(JSON.stringify(tool.inputSchema)).not.toMatch(/rollback|delete_node/);
    });

    it('按文档默认只读索引，显式扫描时补出只存在于仓库的标签', async () => {
        const snapshotId = 'a'.repeat(40);
        const tag = `sisyphustimeline_${DOC_ID}_indexed`;
        const recovered = `sisyphustimeline_${DOC_ID}_recovered`;
        let repoTimedOut = false;
        const request = vi.fn(async (endpoint: string) => {
            if (endpoint === '/api/query/sql') return [{ id: DOC_ID, root_id: DOC_ID, box: 'nb-1', path: `/${DOC_ID}.sy`, type: 'd' }];
            if (endpoint === '/api/attr/getBlockAttrs') return {
                'custom-sisyphus-timeline': JSON.stringify([{ name: '已登记', created: 123, scope: 'document', snapshotId, tag }]),
            };
            if (endpoint === '/api/repo/getRepoTagSnapshots') {
                if (repoTimedOut) throw new Error('Request timeout after 15000ms');
                return { snapshots: [{ id: snapshotId, tag: recovered, created: 456 }] };
            }
            throw new Error(`未预期的调用 ${endpoint}`);
        });
        const list = async (reconcileTags?: boolean) => parseResult(await callTimelineTool(createMockClient({ request }),
            { action: 'list_nodes', documentId: DOC_ID, ...(reconcileTags && { reconcileTags }) },
            buildDefaultToolConfig().timeline, createMockPermissionManager()));
        expect(await list()).toMatchObject({ coverage: 'document_index', total: 1, nodes: [{ tag }] });
        expect(request.mock.calls.some(([endpoint]) => endpoint === '/api/repo/getRepoTagSnapshots')).toBe(false);
        expect(await list(true)).toMatchObject({ coverage: 'repo_tags', total: 2, nodes: [{ tag: recovered }, { tag }] });
        repoTimedOut = true;
        expect(await list(true)).toMatchObject({ coverage: 'document_index', reconciliation: 'timed_out', total: 1, nodes: [{ tag }] });
    });

    it('比较最新且不同的文档历史', async () => {
        const client = createMockClient({ request: vi.fn(async (endpoint: string) => {
            if (endpoint === '/api/query/sql') return [{ id: DOC_ID, root_id: DOC_ID, box: 'nb-1', path: `/${DOC_ID}.sy`, type: 'd' }];
            if (endpoint === '/api/block/getBlockDOM') return { id: DOC_ID, dom: '<div data-node-id="p" data-type="NodeParagraph"><div>当前</div></div>' };
            if (endpoint === '/api/history/searchHistory') return { histories: ['1786434544'], pageCount: 1, totalCount: 1 };
            if (endpoint === '/api/history/getHistoryItems') return { items: [{ title: 'Doc', path: `history/${DOC_ID}.sy`, op: 'update', notebook: 'nb-1' }] };
            if (endpoint === '/api/history/getDocHistoryContent') return { id: DOC_ID, rootID: DOC_ID, content: '<div data-node-id="p" data-type="NodeParagraph"><div>历史</div></div>', isLargeDoc: false };
            return null;
        }) });
        const result = parseResult(await callTimelineTool(client, {
            action: 'compare_recent', documentId: DOC_ID, page: 1, pageSize: 20,
        }, buildDefaultToolConfig().timeline, createMockPermissionManager())) as Record<string, any>;
        expect(result.source).toBe('recent_history');
        expect(result.stats.changedBlocks).toBe(1);
    });

    it('通过标签的文档文件与实时正文比较，且检查历史笔记本读取权限', async () => {
        const historicalNotebook = '20260805200000-abcdeft';
        const tag = `sisyphustimeline_${DOC_ID}_节点`;
        const snapshotId = 'a'.repeat(40);
        const dom = (text: string) => `<div data-node-id="20260805200000-abcdefx" data-type="NodeParagraph"><div>${text}</div></div>`;
        const request = vi.fn(async (endpoint: string, data?: Record<string, unknown>) => {
            if (endpoint === '/api/query/sql') return [{ id: DOC_ID, root_id: DOC_ID, box: 'nb-1', path: `/${DOC_ID}.sy`, type: 'd' }];
            if (endpoint === '/api/attr/getBlockAttrs') return {
                'custom-sisyphus-timeline': JSON.stringify([{ name: '节点', created: 123, scope: 'document', snapshotId, tag }]),
            };
            if (endpoint === '/api/repo/getRepoSnapshots' && data?.id === snapshotId && data?.includeFiles === true) {
                return { snapshots: [{ id: snapshotId, tags: [tag], files: [{ id: 'file', path: `/${historicalNotebook}/${DOC_ID}.sy` }] }] };
            }
            if (endpoint === '/api/repo/openRepoSnapshotFile' && data?.id === 'file') return { content: dom('历史') };
            if (endpoint === '/api/block/getBlockDOM') return { id: DOC_ID, dom: dom('当前') };
            throw new Error(`未预期的调用 ${endpoint}`);
        });
        const client = createMockClient({ request });
        const compare = (canRead?: (id: string) => boolean) => callTimelineTool(client, {
            action: 'compare_node', documentId: DOC_ID, tag,
        }, buildDefaultToolConfig().timeline, createMockPermissionManager({ canRead }));
        expect(parseResult(await compare())).toMatchObject({
            baselineDocumentFound: true, currentSource: 'live_document', currentSnapshotId: null, noChanges: false,
            stats: { changedBlocks: 1 },
            changes: [{ status: 'modified', old: { markdown: '历史' }, current: { markdown: '当前' } }],
        });
        expect(request.mock.calls.some(([endpoint]) => endpoint === '/api/repo/createSnapshot')).toBe(false);
        request.mockClear();
        const denied = await compare(id => id !== historicalNotebook);
        expect(parseResult(denied)).toMatchObject({ error: { type: 'permission_denied' } });
        expect(request.mock.calls.some(([endpoint]) => endpoint === '/api/repo/openRepoSnapshotFile')).toBe(false);
    });

    it('创建全局节点并返回稳定标签', async () => {
        let created = false, tagged = false;
        const client = createMockClient({ request: vi.fn(async (endpoint: string, data?: Record<string, unknown>) => {
            if (endpoint === '/api/repo/getRepoSnapshots') return { snapshots: created ? [{ id: 'current-1', memo: 'release', created: 2 }] : [{ id: 'old', memo: 'old', created: 1 }], pageCount: 1, totalCount: created ? 1 : 1 };
            if (endpoint === '/api/repo/createSnapshot') { created = true; return null; }
            if (endpoint === '/api/repo/getRepoTagSnapshots') return { snapshots: tagged ? [{ id: 'current-1', tag: 'sisyphustimeline_global_release' }] : [] };
            if (endpoint === '/api/repo/tagSnapshot') { tagged = true; return data; }
            return null;
        }) });
        const result = await createTimelineNode(client, { name: 'release', scope: 'global' });
        expect(result.node).toMatchObject({ name: 'release', scope: 'global', snapshotId: 'current-1', tag: 'sisyphustimeline_global_release' });
    });

    it('批量共用一次快照，属性回执超时后核对落盘，重放返回原回执', async () => {
        const ids = [DOC_ID, OTHER_DOC_ID];
        const attrKey = 'custom-sisyphus-timeline';
        const attrs: Record<string, Record<string, string>> = Object.fromEntries(ids.map(id => [id, {}]));
        const snapshotId = 'a'.repeat(40);
        const request = vi.fn(async (endpoint: string, data?: Record<string, unknown>) => {
            if (endpoint === '/api/query/sql') {
                return ids.filter(id => String(data?.stmt).includes(id))
                    .map(id => ({ id, root_id: id, box: 'nb-1', path: `/${id}.sy`, type: 'd' }));
            }
            if (endpoint === '/api/repo/getRepoTagSnapshots' || endpoint === '/api/repo/getRepoSnapshots') throw new Error('Request timeout after 15000ms');
            if (endpoint === '/api/repo/createSnapshot') return { id: snapshotId, created: true };
            if (endpoint === '/api/repo/tagSnapshot') return null;
            if (endpoint === '/api/attr/batchGetBlockAttrs') return attrs;
            if (endpoint === '/api/attr/batchSetBlockAttrs') {
                for (const { id, attrs: nodeAttrs } of data!.blockAttrs as Array<{ id: string; attrs: Record<string, string> }>) {
                    attrs[id] = nodeAttrs;
                }
                throw new Error('Request timeout');
            }
            throw new Error(`未预期的调用 ${endpoint}`);
        });
        const client = createMockClient({ request, readFile: vi.fn(async () => { throw new Error('HTTP error: 404 Not Found'); }) });
        const permMgr = createMockPermissionManager();
        const coordinator = new WriteSafetyCoordinator(client);
        const execution = {
            client, permMgr, category: 'timeline' as const, action: 'create_node', strictMode: true,
            execute: (args: Record<string, unknown>) => callTimelineTool(client, args, buildDefaultToolConfig().timeline, permMgr),
        };
        const args = { action: 'create_node', scope: 'document', name: '批量恢复', documentIds: ids };
        const preflight = parseResult(await coordinator.run({ ...execution, args: { ...args, validateOnly: true } }));
        expect(preflight).toMatchObject({ writeExecuted: false, mutationProtocol: 'request-id-only' });
        const submit = { ...execution, args: { ...args, requestId: preflight.issuedRequestId } };
        const result = parseResult(await coordinator.run(submit));
        expect(result).toMatchObject({ snapshotId, safety: { transactionState: 'committed' } });
        expect(result.nodes).toHaveLength(2);
        expect(JSON.parse(attrs[DOC_ID][attrKey])[0].snapshotId).toBe(snapshotId);
        expect(JSON.parse(attrs[OTHER_DOC_ID][attrKey])[0].snapshotId).toBe(snapshotId);
        expect(parseResult(await coordinator.run(submit))).toMatchObject({ replayed: true, nodes: result.nodes, writeExecuted: false });
        expect(request.mock.calls.filter(([endpoint]) => endpoint === '/api/repo/createSnapshot')).toHaveLength(1);
        expect(request.mock.calls.some(([endpoint]) => endpoint === '/api/repo/getRepoTagSnapshots' || endpoint === '/api/repo/getRepoSnapshots')).toBe(false);
    });

    it('跨进程按原编号续接缺失标签，既不重建快照，也不重复写入已有文档索引', async () => {
        const ids = [DOC_ID, OTHER_DOC_ID], snapshotId = 'a'.repeat(40);
        const attrs = Object.fromEntries(ids.map(id => [id, {}]));
        const snapshots: Array<{ tag: string; id: string }> = [];
        let ledger = '', interrupted = true;
        const request = vi.fn(async (endpoint: string, data?: Record<string, unknown>) => {
            if (endpoint === '/api/query/sql') return ids.filter(id => String(data?.stmt).includes(id))
                .map(id => ({ id, root_id: id, box: 'nb-1', path: `/${id}.sy`, type: 'd' }));
            if (endpoint === '/api/repo/createSnapshot') return { id: snapshotId };
            if (endpoint === '/api/repo/tagSnapshot') {
                if (snapshots.length && interrupted) throw new Error('超时');
                snapshots.push({ tag: String(data?.name), id: snapshotId });
            }
            if (endpoint === '/api/repo/getRepoTagSnapshots') return { snapshots };
            if (endpoint === '/api/attr/batchGetBlockAttrs') return attrs;
            if (endpoint === '/api/attr/batchSetBlockAttrs') {
                const [{ id, attrs: record }] = data!.blockAttrs as { id: string; attrs: object }[];
                attrs[id] = record;
            }
        });
        const client = createMockClient({ request, readFile: async () => ledger || '{"code":404,"msg":"缺失"}',
            writeFile: async (_path: string, value: string) => { ledger = value; } });
        const permMgr = createMockPermissionManager(), config = buildDefaultToolConfig();
        const execution = { client, permMgr, category: 'timeline' as const, action: 'create_node', strictMode: true,
            execute: (args: Record<string, unknown>) => callTimelineTool(client, args, config.timeline, permMgr) };
        const args = { action: 'create_node', scope: 'document', name: '续接', documentIds: ids };
        const coordinator = new WriteSafetyCoordinator(client);
        const preflight = parseResult(await coordinator.run({ ...execution, args: { ...args, validateOnly: true } }));
        const submit = { ...execution, args: { ...args, ...preflight.credentials } };
        expect(parseResult(await coordinator.run(submit)).safety.transactionState).toBe('partial');
        const query = { action: 'get_write_receipt', requestId: submit.args.requestId };
        expect(parseResult(await callSystemTool(client, query, config.system, permMgr))).toMatchObject({
            snapshotId, verifiedIds: [DOC_ID], pendingIds: [OTHER_DOC_ID], resumable: true,
        });
        interrupted = false;
        expect(parseResult(await new WriteSafetyCoordinator(client).run(submit)).safety.transactionState).toBe('committed');
        expect(request.mock.calls.filter(([endpoint]) => endpoint === '/api/repo/createSnapshot')).toHaveLength(1);
        expect(snapshots).toHaveLength(2);
    });

    it('任一批量目标不可写时拒绝预检，不签发编号和建立快照', async () => {
        const client = createMockClient({ request: vi.fn(async (_endpoint: string, data?: Record<string, unknown>) => [
            { id: DOC_ID, root_id: DOC_ID, box: 'ok', path: `/${DOC_ID}.sy`, type: 'd' },
            { id: OTHER_DOC_ID, root_id: OTHER_DOC_ID, box: 'r', path: `/${OTHER_DOC_ID}.sy`, type: 'd' },
        ].filter(item => String(data?.stmt).includes(item.id))) });
        const permMgr = Object.assign(createMockPermissionManager({ canWrite: id => id === 'ok' }), { get: () => 'r' });
        const execute = vi.fn();
        const result = parseResult(await new WriteSafetyCoordinator(client).run({
            client, permMgr, category: 'timeline', action: 'create_node', strictMode: true, execute,
            args: { action: 'create_node', scope: 'document', documentIds: [DOC_ID, OTHER_DOC_ID], name: '批量恢复', validateOnly: true },
        }));
        expect(result).toMatchObject({ writeAttempted: false, error: { type: 'permission_denied' } });
        expect(result).not.toHaveProperty('issuedRequestId');
        expect(execute).not.toHaveBeenCalled();
    });
});
