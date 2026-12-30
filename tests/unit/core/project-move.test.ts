import { expect, it, vi } from 'vitest';
import { planProjectMove, finishProjectMove } from '@/core/project-move';

vi.mock('@/core/project-sources', () => ({
    readProjectHubIds: async () => new Map([['source', 'source'], ['target', 'target']]),
}));
vi.mock('@/core/attribute-governance', () => ({ validateBlockAttributeMutations: async () => undefined }));
vi.mock('@/tools/internal/context', () => ({
    escapeSqlString: (v: string) => v,
    resolveDocumentContextById: async (c: { base: string }, id: string) => ({
        documentId: id, notebook: 'nb', path: (id === 'root' ? c.base : '') + '/' + id + '.sy',
    }),
}));

it('跨项目移动后逐项核对块、引用、来源归属和保留的溯源，拒绝带走进度投影', async () => {
    const attrs = [
        { block_id: 'root', name: 'custom-source-project-id', value: 'source' },
        { block_id: 'note', name: 'custom-provenance-project-id', value: 'source' },
    ];
    const client = {
        base: '/source',
        requestReadEnvelope: async (_: string, { stmt }: { stmt: string }) => ({
            data: stmt.includes('FROM attributes') ? structuredClone(attrs)
                : stmt.includes('FROM refs') ? [{ block_id: 'note', def_block_id: 'external' }]
                    : [{ id: 'root', type: 'd' }, { id: 'note', type: 'p' }],
        }),
        requestWrite: async (_: string, body: { blockAttrs: { id: string; attrs: Record<string, string> }[] }) => {
            expect(body.blockAttrs).toEqual([{ id: 'root', attrs: { 'custom-source-project-id': 'target' } }]);
            attrs[0].value = 'target';
        },
    };
    const perm = { reload: vi.fn(), canRead: () => true, canWrite: () => true, canDelete: () => true } as never;
    const plan = () => planProjectMove(client as never, perm, 'root', 'target', 'source', 'target', false);
    attrs.push({ block_id: 'note', name: 'custom-progress-role', value: 'project-state' });
    await expect(plan()).rejects.toThrow('进度投影');
    attrs.pop();
    const before = await plan();
    client.base = '/target';
    const after = await finishProjectMove(client as never, perm, before);
    expect(after.summary).toMatchObject({ blocks: 2, references: 1, changedBlocks: 1 });
    expect(attrs.map(a => a.value)).toEqual(['target', 'source']);
});
