import { afterEach, expect, it, vi } from 'vitest';
import { SiYuanClient } from '@/api/client';
import { readAutomationStateHash, withAutomationWriteGuard } from '@/core/automation-safety';
import type { PermissionManager } from '@/core/permissions';

const source = '20261021140000-aaaaaaa';
const target = '20261021140000-bbbbbbb';
const block = '20261021140000-ccccccc';

function fixture(version = '3.8.8') {
    const client = new SiYuanClient();
    const config = { spec: 4, rules: [{ enabled: true, trigger: 'block', blockSource: { notebookIDs: ['source'] }, actions: [{ type: 'collect', target: 'current', fields: {} }] }] };
    const view = { id: target, automations: config };
    vi.spyOn(client, 'readFile').mockImplementation(async () => JSON.stringify(view));
    vi.spyOn(client, 'requestRead').mockImplementation(async (endpoint: string, data?: object): Promise<any> => {
        if (endpoint === '/api/system/version') return version;
        if (endpoint === '/api/notebook/lsNotebooks') return { notebooks: [] };
        if (endpoint === '/api/file/readDir') return [{ name: `${target}.json`, isDir: false }];
        if (endpoint === '/api/av/getMirrorDatabaseBlocks') return { refDefs: [{ refID: block }] };
        if (endpoint === '/api/block/getBlockDOM') return { dom: `<div data-type="NodeAttributeView" data-av-id="${target}"></div>` };
        if (endpoint === '/api/query/sql') {
            return (data as any).stmt.includes("type = 'av'") ? [{ id: block }]
                : [{ id: (data as any).stmt.includes(source) ? source : block, root_id: source, box: (data as any).stmt.includes(source) ? 'source' : 'target', path: `/${source}.sy` }];
        }
        throw new Error(`未模拟接口 ${endpoint}`);
    });
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ code: 0, data: null })));
    const permissions = (targetWritable: boolean) => ({ canRead: () => true, canWrite: (id: string) => id === 'source' || targetWritable }) as unknown as PermissionManager;
    return { client, view, fetch, permissions };
}

afterEach(() => { vi.restoreAllMocks(); });

it('空工作区尚无 AV 索引目录时允许严格写入检查', async () => {
    const client = new SiYuanClient();
    vi.spyOn(client, 'requestRead').mockImplementation(async (endpoint: string) => {
        if (endpoint === '/api/system/version') return '3.8.11' as never;
        if (endpoint === '/api/notebook/lsNotebooks') return { notebooks: [] } as never;
        throw new Error('SiYuan API error: 404 - path does not exist');
    });
    await expect(readAutomationStateHash(client)).resolves.toEqual(expect.any(String));
});

it('同一工作区的加密库解锁后，普通库仍核验并写入，加密库的写入被拒', async () => {
    const { client, fetch, permissions } = fixture('3.9.0');
    const encrypted = '20261021140000-ddddddd';
    const secret = '20261021140000-eeeeeee';
    const read = vi.mocked(client.requestRead);
    const regular = read.getMockImplementation()!;
    read.mockImplementation(async (endpoint, data) => {
        if (endpoint === '/api/notebook/lsNotebooks') return { notebooks: [{ id: encrypted, encrypted: true, unlocked: true }] } as never;
        if (endpoint === '/api/file/readDir' && (data as { path: string }).path !== '/data/storage/av') throw new Error('SiYuan API error: -3');
        if (endpoint === '/api/query/sql' && (data as { stmt: string }).stmt.includes(secret)) {
            return [{ id: secret, root_id: secret, box: encrypted, path: `/${secret}.sy` }] as never;
        }
        return regular(endpoint, data);
    });
    await expect(readAutomationStateHash(client, [source])).resolves.toEqual(expect.any(String));
    const write = (id: string) => withAutomationWriteGuard(client, permissions(true), () =>
        client.requestWrite('/api/attr/setBlockAttrs', { id, attrs: { 'custom-topic': '项目' } }));
    await write(source);
    const rejection = { code: 'permission_denied', detailCode: 'encrypted_automation_unverified' };
    await expect(readAutomationStateHash(client, [secret])).rejects.toMatchObject(rejection);
    await expect(write(secret)).rejects.toMatchObject(rejection);
    expect(fetch).toHaveBeenCalledTimes(1);
});

it('来源普通块更新与原生文档复制受全局收集规则约束，拒绝只读目标', async () => {
    const { client, fetch, permissions } = fixture('3.8.8-dev1');
    await expect(withAutomationWriteGuard(client, permissions(false), () => client.requestWrite('/api/attr/setBlockAttrs', { id: source, attrs: { 'custom-topic': '项目' } })))
        .rejects.toMatchObject({ code: 'permission_denied' });
    await expect(withAutomationWriteGuard(client, permissions(false), () => client.requestWrite('/api/filetree/duplicateDoc', { id: source })))
        .rejects.toMatchObject({ code: 'permission_denied' });
    expect(fetch).not.toHaveBeenCalled();
});

it('授权范围内提交一次，规则变化进入预检摘要，规则停用不再触发旧规则', async () => {
    const { client, view, fetch, permissions } = fixture();
    const before = await readAutomationStateHash(client);
    await withAutomationWriteGuard(client, permissions(true), () => client.requestWrite('/api/attr/setBlockAttrs', { id: source, attrs: { 'custom-topic': '项目' } }));
    expect(fetch).toHaveBeenCalledTimes(1);
    view.automations.rules[0].enabled = false;
    expect(await readAutomationStateHash(client)).not.toBe(before);
    await withAutomationWriteGuard(client, permissions(true), () => client.requestWrite('/api/transactions', { transactions: [{ doOperations: [{ action: 'setAttrViewAutomations', avID: target, data: view.automations }] }] }));
    expect(fetch).toHaveBeenCalledTimes(2);
});

it('摘要未变时跳过定义下载，同秒新增越权规则仍拦截写入', async () => {
    const { client, view, permissions, fetch } = fixture();
    const { createHash } = await import('node:crypto');
    const bytes = () => Buffer.from('\uFEFF' + JSON.stringify(view));
    const binary = vi.spyOn(client, 'readFileBinary').mockImplementation(async () => bytes());
    const read = vi.mocked(client.requestRead);
    const original = read.getMockImplementation()!;
    read.mockImplementation(async (endpoint, data) => endpoint === '/api/file/readDir'
        ? [{ name: target + '.json', updated: 1, avSHA256: createHash('sha256').update(bytes()).digest('hex') }] as never
        : original(endpoint, data));
    view.automations.rules[0].enabled = false;
    await readAutomationStateHash(client);
    await readAutomationStateHash(client);
    expect(binary).toHaveBeenCalledTimes(1);
    view.automations.rules[0].enabled = true;
    await expect(withAutomationWriteGuard(client, permissions(false), () =>
        client.requestWrite('/api/attr/setBlockAttrs', { id: source, attrs: {} }))).rejects.toMatchObject({ code: 'permission_denied' });
    expect(fetch).not.toHaveBeenCalled();
});
