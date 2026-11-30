import { describe, expect, it, vi } from 'vitest';

import { TIMELINE_ACTIONS, buildDefaultToolConfig } from '@/core/config';
import { createTimelineNode } from '@/shared/timeline-service';
import { callTimelineTool, listTimelineTools } from '@/tools/timeline';
import { createMockClient } from '../../helpers/mock-client';
import { createMockPermissionManager } from '../../helpers/mock-permissions';
import { parseResult } from '../../helpers/parse-result';

const DOC_ID = '20260805200000-abcdefg';

describe('timeline 工具', () => {
    it('只暴露列出、创建和比较动作', () => {
        const [tool] = listTimelineTools(buildDefaultToolConfig().timeline);
        expect(tool.inputSchema.properties.action.enum).toEqual([...TIMELINE_ACTIONS, 'help']);
        expect(JSON.stringify(tool.inputSchema)).not.toMatch(/rollback|delete_node/);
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
        let created = false;
        const client = createMockClient({ request: vi.fn(async (endpoint: string, data?: Record<string, unknown>) => {
            if (endpoint === '/api/repo/getRepoSnapshots') return { snapshots: created ? [{ id: 'current-1', memo: 'release', created: 2 }] : [{ id: 'old', memo: 'old', created: 1 }], pageCount: 1, totalCount: created ? 1 : 1 };
            if (endpoint === '/api/repo/createSnapshot') { created = true; return null; }
            if (endpoint === '/api/repo/getRepoTagSnapshots') return { snapshots: [] };
            if (endpoint === '/api/repo/tagSnapshot') return data;
            return null;
        }) });
        const result = await createTimelineNode(client, { name: 'release', scope: 'global' });
        expect(result.node).toMatchObject({ name: 'release', scope: 'global', snapshotId: 'current-1', tag: 'sisyphustimeline_global_release' });
    });
});
