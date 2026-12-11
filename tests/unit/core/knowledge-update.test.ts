import { expect, it, vi } from 'vitest';
import { KNOWLEDGE_UPDATE_ATTR, readKnowledgeUpdateLedger, validateKnowledgeUpdateMutation } from '@/core/knowledge-update';
import { createMockClient } from '../../helpers/mock-client';
import { createMockPermissionManager } from '../../helpers/mock-permissions';
import { verifyProjectKnowledgeCatalogBindings } from '@/tools/project/knowledge-catalog';

const hub = '20261121131600-aaac123';
const target = '20261121131600-aaac124';
const notebook = '20261121131600-aaac125';
const reuse = '20261121131600-aaac126';
const wrong = '20261121131600-aaac127';
vi.mock('@/core/project-sources', () => ({
    readProjectSourceState: async () => ({ record: { hubBlockId: '20261121131600-aaac123' } }),
}));
vi.mock('@/tools/project/knowledge-catalog', () => ({ verifyProjectKnowledgeCatalogBindings: vi.fn() }));

it('中断后显示目录待办，只有资料位置与目录均回读后才能关账', async () => {
    const catalog = vi.mocked(verifyProjectKnowledgeCatalogBindings);
    catalog.mockRejectedValue(new Error('目录尚无有效绑定。'));
    const source = { key: '附件', revision: '核定版本', disposition: 'reused', sourceBlockId: target, reuseBlockId: reuse };
    const ledger = {
        version: 1, projectId: 'audit', covered: [],
        pending: {
            batchId: 'batch', workstream: '主线', phase: 'sources', sources: [{ ...source, disposition: 'pending' }],
            atomIds: [], relationIds: [], nextStep: '检查目录绑定',
            operations: [
                { key: '正文', kind: 'document', state: 'pending', sourceKey: source.key, path: '/资料/正文' },
                { key: '目录', kind: 'catalog', state: 'pending', sourceKey: source.key },
            ] as Record<string, string>[],
        },
    };
    const docAttrs = { 'custom-source-project-id': ledger.projectId, 'custom-source-role': 'source-document', 'custom-source-revision': source.revision };
    const encode = (value: unknown) => ({ [KNOWLEDGE_UPDATE_ATTR]: JSON.stringify(value) });
    let saved: Record<string, string> = {};
    const wrongAttrs: Record<string, string> = { 'custom-source-role': 'source-document' };
    const client = createMockClient({ request: vi.fn(async (endpoint: string, data?: Record<string, unknown>) => {
        switch (endpoint) {
            case '/api/attr/getBlockAttrs': return data?.id === wrong ? wrongAttrs : data?.id === target ? docAttrs : data?.id === reuse
                ? { 'custom-knowledge-project-id': 'audit', 'custom-atom-type': 'evidence', 'custom-source-revision': source.revision }
                : saved;
            case '/api/query/sql': return [{ id: String(data?.stmt).includes(reuse) ? reuse
                : String(data?.stmt).includes("hpath = '/范围'") ? wrong : target,
                root_id: target, box: notebook, path: '/' + target + '.sy' }];
            case '/api/notebook/lsNotebooks': return { notebooks: [{ id: notebook, name: '资料' }] };
            case '/api/filetree/getIDsByHPath': return [data?.path === '/范围' ? wrong : target];
            case '/api/filetree/getPathByID': return { notebook, path: '/' + data?.id + '.sy' };
            case '/api/filetree/getHPathByID': return data?.id === wrong ? '/范围' : '/正文';
            default: throw new Error(endpoint);
        }
    }) });
    const permissions = createMockPermissionManager();
    const apply = async (value: unknown) => {
        const next = encode(value);
        await validateKnowledgeUpdateMutation(client, permissions, hub, next, saved);
        saved = next;
    };
    await apply(ledger);
    const current = structuredClone(ledger);
    current.pending.phase = 'projection';
    current.pending.sources = [source];
    Object.assign(current.pending.operations[0], { state: 'verified', targetId: target });
    await apply(current);
    expect(await readKnowledgeUpdateLedger(client, hub, 'audit')).toMatchObject({
        status: 'pending', pendingOperations: [{ key: '目录', kind: 'catalog' }], verifiedOperationCount: 1,
    });
    await expect(apply({ ...current, pending: { ...current.pending, operations: current.pending.operations.slice(0, 1) } }))
        .rejects.toThrow('须保留待办');
    await expect(apply({ version: 1, projectId: 'audit', covered: current.pending.sources }))
        .rejects.toThrow('仍有待核文档、目录或关系操作');
    current.pending.sources = [source];
    Object.assign(current.pending.operations[1], { state: 'verified', targetId: target });
    await expect(apply(current)).rejects.toThrow('目录尚无有效绑定');
    expect(catalog).toHaveBeenCalledWith(client, permissions, 'audit', '主线', [], [{ id: target, status: 'reused' }]);
    expect(await readKnowledgeUpdateLedger(client, hub, 'audit')).toMatchObject({ pendingOperations: [{ key: '目录', kind: 'catalog' }] });
    catalog.mockResolvedValue(undefined);
    await apply(current);
    const invalid = { key: '范围', kind: 'document', state: 'pending', sourceKey: source.key, path: '/资料/范围' };
    current.pending.operations.push(invalid);
    await apply(current);
    const voided = { ...invalid, state: 'voided', voidReason: '范围页误挂到已核验的正文来源。' };
    current.pending.operations[2] = voided;
    await expect(apply(current)).rejects.toThrow('待核路径已有资料文档属性');
    delete wrongAttrs['custom-source-role'];
    await apply(current);
    const finished = { version: 1, projectId: 'audit', covered: [source] };
    await expect(apply(finished)).rejects.toThrow('作废操作原样追加');
    await apply({ ...finished, voidedOperations: [{ batchId: 'batch', operation: voided }] });
    expect(await readKnowledgeUpdateLedger(client, hub, 'audit')).toMatchObject({
        status: 'ready', coveredCount: 1, archivedVoidedOperationCount: 1,
    });
});

it('关账核验超过内核默认返回上限的事件引用，并拒绝真正缺失的目标', async () => {
    const event = '20261121131600-aaac128';
    const targets = Array.from({ length: 65 }, (_, index) => `20261121131600-${String(index).padStart(7, '0')}`);
    const source = { key: '附件', revision: '核定版本', disposition: 'compiled' };
    const closed = { version: 1, projectId: 'audit', covered: [source] };
    const previous = { ...closed, covered: [], pending: { batchId: 'batch', workstream: '主线', phase: 'projection',
        sources: [source], atomIds: targets, relationIds: [], eventBlockId: event, nextStep: '关账' } };
    const stored = { [KNOWLEDGE_UPDATE_ATTR]: JSON.stringify(previous) };
    const eventAttrs = {
        'custom-provenance-kind': 'event', 'custom-provenance-schema': '1',
        'custom-progress-kind': 'knowledge', 'custom-progress-schema': '1',
        'custom-provenance-project-id': 'audit', 'custom-provenance-event-id': 'batch',
        'custom-progress-workstream': '主线', 'custom-provenance-target-atom-ids': JSON.stringify(targets),
    };
    let indexed = targets;
    vi.mocked(verifyProjectKnowledgeCatalogBindings).mockResolvedValue(undefined);
    const client = createMockClient({ request: vi.fn(async (endpoint: string, data?: Record<string, unknown>) => {
        if (endpoint === '/api/attr/getBlockAttrs') return data?.id === event ? eventAttrs : stored;
        if (endpoint !== '/api/query/sql') throw new Error(endpoint);
        const stmt = String(data?.stmt);
        if (!stmt.includes('refs')) return [{ id: event, box: notebook }];
        const limit = Number(stmt.match(/LIMIT (\d+)$/)?.[1] ?? 64);
        return indexed.slice(0, limit).map(def_block_id => ({ block_id: event, def_block_id }));
    }) });
    const close = () => validateKnowledgeUpdateMutation(client, createMockPermissionManager(), hub,
        { [KNOWLEDGE_UPDATE_ATTR]: JSON.stringify(closed) }, stored);
    await expect(close()).resolves.toBe('audit');
    indexed = targets.slice(0, -1);
    await expect(close()).rejects.toThrow('知识事件反查引用尚未完整');
});
