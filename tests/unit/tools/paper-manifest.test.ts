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
