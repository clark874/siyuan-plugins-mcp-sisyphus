import { describe, expect, it, vi } from 'vitest';

import { WriteSafetyCoordinator } from '@/core/write-safety-coordinator';
import { createMockPermissionManager } from '../../helpers/mock-permissions';
import { parseResult } from '../../helpers/parse-result';

function uuidV7(now = Date.now(), suffix = '000000000002') {
    const timestamp = now.toString(16).padStart(12, '0');
    return `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7000-8000-${suffix}`;
}

function success(payload: Record<string, unknown>) {
    return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }], structuredContent: payload };
}

describe('严格安全写入协调器', () => {
    it('为仅需请求编号的新增动作签发编号且不执行', async () => {
        const execute = vi.fn();
        const parentID = '20260821000000-parent1';
        const client = {
            requestRead: vi.fn(async () => [{ id: parentID, root_id: parentID, box: 'nb-1', path: '/doc.sy', type: 'd' }]),
        } as never;
        const result = parseResult(await new WriteSafetyCoordinator(client).run({
            client,
            permMgr: createMockPermissionManager({ canWrite: () => true }),
            category: 'block',
            action: 'append',
            args: { action: 'append', parentID, dataType: 'markdown', data: '新增正文', validateOnly: true },
            strictMode: true,
            execute,
        }));
        expect(result).toMatchObject({ validateOnly: true, writeExecuted: false, mutationProtocol: 'request-id-only' });
        expect(result.issuedRequestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(execute).not.toHaveBeenCalled();
    });

    it('标题追加在严格预检阶段拒绝且不签发请求编号', async () => {
        const parentID = '20260821000000-heading';
        const execute = vi.fn();
        const requestRead = vi.fn(async (endpoint: string) => endpoint === '/api/query/sql'
            ? [{ id: parentID, root_id: 'doc-1', box: 'nb-1', path: '/doc-1.sy', type: 'h' }]
            : { dom: '<div data-node-id="20260821000000-heading" data-type="NodeHeading">标题</div>' });
        const client = { requestRead } as never;
        const result = parseResult(await new WriteSafetyCoordinator(client).run({
            client, permMgr: createMockPermissionManager({ canWrite: () => true }),
            category: 'block', action: 'append', args: { action: 'append', parentID, dataType: 'markdown', data: '正文', validateOnly: true },
            strictMode: true, execute,
        }));
        expect(result).toMatchObject({ validateOnly: true, writeAttempted: false, writeExecuted: false,
            error: { code: 'append_parent_is_heading', blockId: parentID } });
        expect(result.issuedRequestId).toBeUndefined();
        expect(execute).not.toHaveBeenCalled();
    });

    it('拒绝缺失或格式错误的严格写入凭据', async () => {
        const client = { readFile: vi.fn(async () => { throw new Error('HTTP error: 404 Not Found'); }), requestRead: vi.fn() } as never;
        const coordinator = new WriteSafetyCoordinator(client);
        const base = {
            client, permMgr: createMockPermissionManager(), category: 'block' as const,
            action: 'update', strictMode: true, execute: vi.fn(),
        };
        const missing = parseResult(await coordinator.run({ ...base, args: { action: 'update', id: '20260812000000-abcdefg' } }));
        expect(missing.error).toMatchObject({ type: 'validation_error', code: 'precondition_required' });
        const malformed = parseResult(await coordinator.run({ ...base, args: { action: 'update', id: '20260812000000-abcdefg', requestId: 'not-a-uuidv7' } }));
        expect(malformed.error).toMatchObject({ type: 'validation_error', code: 'invalid_request_id' });
    });

    it('完成状态预检、单次提交和请求编号重放', async () => {
        let updated = '20260812010101';
        let ledger: string | undefined;
        const client = {
            readFile: vi.fn(async () => { if (ledger === undefined) throw new Error('HTTP error: 404 Not Found'); return ledger; }),
            writeFile: vi.fn(async (_path, content) => { ledger = content; }),
            requestRead: vi.fn(async (endpoint: string) => {
                if (endpoint === '/api/block/checkBlockExist') return true;
                if (endpoint === '/api/block/getBlockInfo') return { id: '20260812000000-abcdefg', box: 'nb-1', updated };
                if (endpoint === '/api/attr/getBlockAttrs') return {};
                if (endpoint === '/api/block/getBlockKramdown') return { kramdown: updated };
                if (endpoint === '/api/block/getChildBlocks' || endpoint === '/api/query/sql') return [];
                return null;
            }),
        } as never;
        const permMgr = createMockPermissionManager({ canWrite: () => true, canDelete: () => true });
        permMgr.get = vi.fn(() => 'rwd');
        permMgr.getAll = vi.fn(() => ({ 'nb-1': 'rwd' }));
        const coordinator = new WriteSafetyCoordinator(client);
        const baseArgs = { action: 'update', id: '20260812000000-abcdefg', dataType: 'markdown', data: '更新正文' };
        const preflight = parseResult(await coordinator.run({
            client, permMgr, category: 'block', action: 'update', args: { ...baseArgs, validateOnly: true }, strictMode: true, execute: vi.fn(),
        }));
        expect(preflight.stateHash).toMatch(/^lease:v1:/);

        const execute = vi.fn(async () => { updated = '20260812020202'; return success({ success: true }); });
        const args = { ...baseArgs, requestId: String(preflight.issuedRequestId), expectedStateHash: String(preflight.stateHash) };
        const committed = parseResult(await new WriteSafetyCoordinator(client).run({ client, permMgr, category: 'block', action: 'update', args, strictMode: true, execute }));
        expect(committed.safety).toMatchObject({ transactionState: 'committed', writeExecuted: true });
        const replayed = parseResult(await coordinator.run({ client, permMgr, category: 'block', action: 'update', args, strictMode: true, execute }));
        expect(replayed.replayed).toBe(true);
        expect(execute).toHaveBeenCalledTimes(1);
    });

    it('严格模式关闭时不接受 validateOnly', async () => {
        const execute = vi.fn();
        const result = parseResult(await new WriteSafetyCoordinator({} as never).run({
            client: {} as never, permMgr: createMockPermissionManager(), category: 'tag', action: 'remove',
            args: { action: 'remove', label: 'obsolete', validateOnly: true }, strictMode: false, execute,
        }));
        expect(result.error.code).toBe('strict_mode_disabled');
        expect(execute).not.toHaveBeenCalled();
    });

    it('预检后先回读恢复点再删除，按原文档 ID 核对，重放返回原恢复点', async () => {
        const id = '20260812000000-abcdefg';
        const notebook = '20260812000000-noteb01';
        const snapshotId = 'a'.repeat(40);
        let removed = false;
        let tag: string | undefined;
        let verified = false;
        const read = vi.fn(async (endpoint: string, data?: Record<string, unknown>) => {
            if (endpoint === '/api/notebook/lsNotebooks') return { notebooks: [{ id: notebook, name: '测试' }] };
            if (endpoint === '/api/filetree/getIDsByHPath') {
                if (removed) throw Object.assign(new Error('索引尚未就绪'), { reason: 'indexUnavailable' });
                return [id];
            }
            if (endpoint === '/api/filetree/getPathByID') return { notebook, path: `/${id}.sy` };
            if (endpoint === '/api/filetree/getHPathByID') return '/待删除';
            if (endpoint === '/api/repo/getRepoTagSnapshots') return { snapshots: tag ? [{ id: snapshotId, tag }] : [] };
            if (endpoint === '/api/repo/getRepoSnapshots') {
                if (!data?.includeFiles) return { snapshots: [] };
                verified = true;
                return { snapshots: [{ id: snapshotId, files: [{ id: 'file', path: `/${notebook}/${id}.sy` }] }] };
            }
            if (endpoint === '/api/block/checkBlockExist') return !removed;
            if (endpoint === '/api/block/getChildBlocks' || endpoint === '/api/query/sql') return [];
            return null;
        });
        const write = vi.fn(async (endpoint: string, data?: Record<string, unknown>) => {
            if (endpoint === '/api/repo/createSnapshot') return { id: snapshotId, created: true };
            if (endpoint === '/api/repo/tagSnapshot') tag = String(data?.name);
            return null;
        });
        const client = { requestRead: read, requestWrite: write, readFile: vi.fn(async () => { throw new Error('HTTP error: 404'); }), writeFile: vi.fn() } as never;
        const coordinator = new WriteSafetyCoordinator(client);
        const execute = vi.fn(async () => {
            expect(tag && verified).toBe(true);
            removed = true;
            return success({ success: true, id });
        });
        const base = { client, permMgr: createMockPermissionManager(), category: 'fs' as const, action: 'rm', strictMode: true, execute };
        const args = { action: 'rm', path: '/测试/待删除' };
        const plan = parseResult(await coordinator.run({ ...base, args: { ...args, validateOnly: true } }));
        expect(plan.autoCheckpointRequired).toBe(true);
        expect(write).not.toHaveBeenCalled();
        const submit = { ...base, args: { ...args, requestId: plan.issuedRequestId, expectedStateHash: plan.stateHash } };
        const result = parseResult(await coordinator.run(submit));

        const autoCheckpoint = { tag, snapshotId, documentIds: [id], scope: 'documents' };
        expect(result.safety).toMatchObject({ transactionState: 'committed', autoCheckpoint });
        expect(parseResult(await coordinator.run(submit))).toMatchObject({ replayed: true, writeExecuted: false, autoCheckpoint });
        expect(write.mock.calls.filter(([endpoint]) => endpoint === '/api/repo/createSnapshot')).toHaveLength(1);
        expect(read).toHaveBeenCalledWith('/api/block/checkBlockExist', { id });
        expect(execute).toHaveBeenCalledTimes(1);
    });

    it('创建时间线后按仓库专用时限回读标签，写入只执行一次', async () => {
        const requestRead = vi.fn(async (_endpoint: string, _args: object, options?: { timeoutMs?: number }) => {
            if (options?.timeoutMs !== 15_000) throw new Error('Request timeout after 5000ms');
            return { snapshots: [{ id: 'snapshot-1', tag: 'sisyphustimeline_global_release' }] };
        });
        const client = {
            readFile: vi.fn(async () => { throw new Error('HTTP error: 404 Not Found'); }),
            writeFile: vi.fn(async () => undefined), requestRead,
        } as never;
        const execute = vi.fn(async () => success({ node: { snapshotId: 'snapshot-1', tag: 'sisyphustimeline_global_release' } }));
        const result = parseResult(await new WriteSafetyCoordinator(client).run({
            client, permMgr: createMockPermissionManager(), category: 'timeline', action: 'create_node', strictMode: true,
            args: { action: 'create_node', name: '发布', scope: 'global', requestId: uuidV7() }, execute,
        }));
        expect(result.safety).toMatchObject({ transactionState: 'committed', writeExecuted: true });
        expect(execute).toHaveBeenCalledTimes(1);
        expect(requestRead).toHaveBeenCalledWith('/api/repo/getRepoTagSnapshots', {}, { timeoutMs: 15_000 });
    });

    it('第三方扩展副作用不执行 validateOnly', async () => {
        const execute = vi.fn();
        const result = parseResult(await new WriteSafetyCoordinator({} as never).run({
            client: {} as never, permMgr: createMockPermissionManager(), category: 'extension', action: 'third_party_write',
            args: { action: 'third_party_write', validateOnly: true }, strictMode: true, execute,
        }));
        expect(result.error.code).toBe('preflight_unavailable');
        expect(execute).not.toHaveBeenCalled();
    });
});
