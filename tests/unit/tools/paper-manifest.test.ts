import { expect, it } from 'vitest';
import { lintPaperClaims, paperManifest } from '@/tools/project/paper-manifest';
import { validatePriorArtDescriptor } from '@/core/knowledge-prior-art';
import { createMockClient } from '../../helpers/mock-client';
import { createMockPermissionManager } from '../../helpers/mock-permissions';

const args = { action: 'paper_manifest' as const, projectId: 'math', paperKey: 'B3' };
const main = { id: '20261218000000-aaaaaaa', box: 'a', theoremKey: 'T', primaryPaper: 'B3', symbolDefs: '{"x":"向量"}' };
const base = { id: '20261218000000-bbbbbbb', box: 'a', theoremKey: 'T', primaryPaper: 'B1', symbolDefs: '{"x":"矩阵"}' };
const shared = { id: '20261218000000-ccccccc', box: 'a', primaryPaper: 'B1', reusingPapers: 'B3', boundary: 'shared-foundation' };

it('主报按内部身份查重，依赖提示和明确复用分列，巡检共用判定', async () => {
    const client = createMockClient({ request: async (_, { stmt }) => {
        if (stmt.includes('paper_manifest')) return [main, base, shared];
        if (stmt.includes('AS relation_id')) return [{ relation_id: '20261218000000-rrrrrrr', relation_box: 'a', kind: 'derived-from',
            from_id: main.id, from_box: 'a', from_type: 'theorem', to_id: base.id, to_box: 'a', to_type: 'theorem' }];
        return [];
    } });
    const permissions = createMockPermissionManager();
    const result = await paperManifest(client, permissions, args);
    expect(result.partial).toBe(false);
    expect(result.primaryClaims.map(c => c.id)).toEqual([main.id]);
    expect(result.reusedClaims.map(c => c.id)).toEqual([shared.id]);
    expect(result.disclosures).toContainEqual(expect.objectContaining({ id: base.id, registered: false, via: main.id }));
    expect(result.warnings.map(w => w.rule)).toContain('symbol_definition_mismatch');
    const audit = await lintPaperClaims(client, permissions, [{ ...main, projectId: args.projectId }]);
    expect(audit.findings.map(w => w.rule)).toEqual(['duplicate_primary_paper_claim', 'unbounded_cross_paper_reuse']);
});

it('权限排除的同键块不参与判断，不泄露其标识，拒绝自我复用', async () => {
    const client = createMockClient({ request: async (_, { stmt }) => stmt.includes('paper_manifest') ? [main, { ...base, box: 'b' }] : [] });
    const result = await paperManifest(client, createMockPermissionManager({ canRead: box => box === 'a' }), args);
    expect(result.partial).toBe(true);
    expect(JSON.stringify(result)).not.toContain(base.id);
    expect(() => validatePriorArtDescriptor({ 'custom-primary-paper': 'B3', 'custom-reusing-papers': 'B1;B3' })).toThrow(/主报/);
});

it('跨过旧的五百块上限后仍回收末页主报及首页依赖', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({ id: '20261217000000-' + String(i).padStart(7, '0'), box: 'a' }));
    const client = createMockClient({ request: async (_, { stmt }) => {
        if (stmt.includes('paper_manifest')) {
            const cursor = stmt.match(/b\.id > '([^']+)'/)?.[1] ?? '';
            return [{ ...base, id: rows[0].id }, ...rows.slice(1), main]
                .filter(r => r.id > cursor).slice(0, Number(stmt.match(/LIMIT (\d+)$/)?.[1]));
        }
        if (stmt.includes('AS relation_id') && stmt.includes(main.id)) return [{
            relation_id: '20261218000000-rrrrrrr', relation_box: 'a', kind: 'derived-from',
            from_id: main.id, from_box: 'a', from_type: 'theorem', to_id: rows[0].id, to_box: 'a', to_type: 'theorem',
        }];
        return [];
    } });
    const result = await paperManifest(client, createMockPermissionManager(), args);
    expect(result.primaryClaims.map(c => c.id)).toEqual([main.id]);
    expect(result.disclosures).toContainEqual(expect.objectContaining({ id: rows[0].id, via: main.id }));
});

it('批量清单复用一次读取，限制进入证明责任且不触发披露', async () => {
    let reads = 0;
    const client = createMockClient({ request: async (_, { stmt }) => {
        if (stmt.includes('paper_manifest')) { reads++; return [main, { ...base, theoremKey: '限制' }]; }
        if (stmt.includes('AS relation_id')) return [{
            relation_id: '20261218000000-rrrrrrr', relation_box: 'a', kind: 'constrained-by',
            from_id: main.id, from_box: 'a', from_type: 'theorem', to_id: base.id, to_box: 'a', to_type: 'constraint',
        }];
        return [];
    } });
    const permissions = createMockPermissionManager();
    const batch = await paperManifest(client, permissions, { action: 'paper_manifest', projectId: 'math', paperKeys: ['B3','B1'], proof: true });
    expect(batch).toMatchObject({ papers: [{ disclosures: [], proof: { restrictionReach: [base.id] } }, { paperKey: 'B1' }] });
    expect(reads).toBe(1);
    await expect(paperManifest(client, permissions, { ...args, paperKeys: ['B1'] })).rejects.toThrow(/只能/);
});

it('条件解须给出剩余范围，重新读取后按证明、关系与来源版本决定复审', async () => {
    const id = '20261218000000-rrrrrrr', sourceId = shared.id;
    let revision = '初版', review = '', proof = '证明', edge = "(("+main.id+" '目标原子'))", updated = '20261218000000';
    const client = createMockClient({ request: async (_, { stmt }) => {
        if (stmt.includes('paper_manifest')) return [
            { ...main, review, atomType: 'open_problem', workstream: '数学' },
            { ...base, sourceId, atomType: 'proof', workstream: '数学' }];
        if (stmt.includes('AS relation_id')) return [{ relation_id: id, relation_box: 'a', kind: 'resolves',
            from_id: base.id, from_box: 'a', from_type: 'proof', to_id: main.id, to_box: 'a', to_type: 'open_problem' }];
        if (stmt.includes('box,markdown')) return [main.id,base.id,id].map((id,i) => ({id,box:'a',m0:i===1?revision:null,markdown:['问题',proof,edge][i]}));
        if (stmt.includes('box,updated,hash')) return [{id:sourceId,box:'a',updated}];
        return [];
    } });
    const read = async () => (await paperManifest(client,createMockPermissionManager(),
        {...args,auditWorkstream:'数学'}) as unknown as {audit:{reviews:{basis:string;state:string}[]}}).audit.reviews[0];
    const {basis} = await read();
    const record = {basis,verdict:'retain',reason:'仅线性约束',evidence:'证明第一节',reviewedAt:'2026-12-19T08:00:00Z'};
    review = JSON.stringify(record);
    expect((await read()).state).toBe('invalid');
    review = JSON.stringify({...record,resolution:{status:'conditional',scope:'固定核',conditions:'有理基',remaining:'非线性'}});
    expect((await read()).state).toBe('retained');
    edge = "(("+main.id+" '新标题'))";
    expect((await read()).state).toBe('retained');
    revision = '新版';
    expect((await read()).state).toBe('recheck');
    revision = '初版'; proof = '修正证明';
    expect((await read()).state).toBe('recheck');
    proof = '证明'; edge = '范围改变';
    expect((await read()).state).toBe('recheck');
    edge = "(("+main.id+" '目标原子'))"; updated = '20261219000000';
    expect((await read()).state).toBe('recheck');
});
