import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WriteOutcomeUnknownError, type SiYuanClient } from '../../../src/api/client';
import { buildDefaultToolConfig, MCP_TOOLS_CONFIG_API_PATH } from '../../../src/core/config';
import type { PermissionManager } from '../../../src/core/permissions';
import { PROJECT_SOURCE_REGISTRY_PATH } from '../../../src/core/project-sources';
import { VERIFIED_WRITE_STATE_HASH } from '../../../src/core/write-safety-hash';
import { handleKnowledgeFsWrite, readKnowledgeFsWriteState } from '../../../src/tools/fs/knowledge-write';
import { compileMilestone } from '../../../src/tools/project/milestone';
import { WritePreflightSigner } from '../../../src/core/write-preflight-lease';
import { WriteSafetyLedger } from '../../../src/core/write-safety-ledger';
import * as catalog from '../../../src/tools/project/knowledge-catalog';
import * as av from '../../../src/tools/av/handlers';

const DOC = '20261121123000-aaac123';
const NOTEBOOK = '20261121123000-aaac124';
const PATH = '/研究/目录';
const READ = '/api/block/getChildBlocks';
const APPEND = '/api/block/appendBlock';

function fixture(writable = true) {
    const children = new Map<string, { id: string; type: string; markdown: string }>();
    const attributes = new Map<string, Record<string, string>>();
    const read = vi.fn(async (endpoint: string, value: Record<string, any> = {}) => {
        switch (endpoint) {
            case '/api/notebook/lsNotebooks': return { notebooks: [{ id: NOTEBOOK, name: '研究' }] };
            case '/api/filetree/getIDsByHPath': return [DOC];
            case '/api/filetree/getPathByID': return { notebook: NOTEBOOK, path: '/' + DOC + '.sy' };
            case '/api/filetree/getHPathByID': return '/目录';
            case '/api/query/sql': return [];
            case '/api/attr/batchGetBlockAttrs':
                return Object.fromEntries(value.ids.map((id: string) => [id, attributes.get(id)]));
            case '/api/lute/md2html':
                return { html: value.markdown.split('\n\n').map((item: string) => {
                    const [text, ial = ''] = item.split('\n');
                    const tag = text.startsWith('# ') ? 'h1' : 'p';
                    return `<${tag} ${ial.slice(3, -2)}>${text}</${tag}>`;
                }).join('\n') };
            case READ: return [...children.values()];
            default: throw new Error('未预期的读取路径 ' + endpoint);
        }
    });
    const write = vi.fn(async (endpoint: string, value: Record<string, any>) => {
        expect(endpoint).toBe(APPEND);
        expect(value.parentID).toBe(DOC);
        for (const input of value.data.split('\n\n')) {
            const [markdown, ial] = input.split('\n');
            const attrs = Object.fromEntries([...ial.matchAll(/([\w-]+)="([^"]*)"/g)].map(match => match.slice(1)));
            children.set(attrs.id, { id: attrs.id, type: 'p', markdown });
            attributes.set(attrs.id, attrs);
        }
    });
    const client = { requestRead: read, requestWrite: write } as unknown as SiYuanClient;
    const permMgr = {
        reload: vi.fn(), getAll: () => ({}), canRead: () => true, canWrite: () => writable,
    } as unknown as PermissionManager;
    return { client, permMgr, read, write, children, attributes };
}

const atom = (name: string, markdown = '证据对应原始资料。') => ({ markdown, attrs: { name, 'custom-atom-type': 'evidence' } });
const payload = (result: Awaited<ReturnType<typeof handleKnowledgeFsWrite>>) => JSON.parse((result.content[0] as { text: string }).text);

describe('知识原子批量追加', () => {
    it('写前阻止数学后缀被误解析，保留行内公式、代码及强调', async () => {
        const env = fixture();
        const check = async (text: string) => (await readKnowledgeFsWriteState(env.client, env.permMgr,
            { action:'write_atoms', path: PATH, batchId: '星号', atoms:[atom('定理', text)] })).summary;
        expect(await check('白化后 D*≼D̃，Z=(1+s)D*−D₀。')).toMatchObject({
            ready: false, failed: [{ code:'ambiguous_math_asterisk' }],
        });
        expect(await check('**约束** $D^*$ 与 `D*…D*`、D⋆ 一致。')).toMatchObject({ ready:true, failed:[] });
        expect(env.write).not.toHaveBeenCalled();
    });

    it('阶段编译拒绝未知资料键，按资料键区分同路径资料，差量核验失败后原请求只续验不重写', async () => {
        const env = fixture();
        const ids = ['20261121123000-source1', '20261121123000-source2'];
        const projectId = 'milestone';
        const args = { action: 'compile_milestone', projectId, milestone: '证明', path: PATH,
            sources: ['甲','乙'].map(title => ({ title, sourceKey: title, sourcePath: '/同一原稿', markdown: title })),
            atoms: ['乙','甲'].map(name => ({ ...atom(name), sourceRef: '$' + name, sourceRange: '第二节' })) };
        env.attributes.set(DOC, {});
        const read = env.read.getMockImplementation()!;
        env.read.mockImplementation(async (endpoint, input) => {
            if (endpoint === '/api/block/getDocInfo') return { id: DOC, rootID: DOC, name: '目录' };
            if (endpoint === '/api/filetree/getIDsByHPath' && input.path.startsWith('/目录/'))
                return env.attributes.has(ids[0]) ? [ids[input.path.endsWith('甲') ? 0 : 1]] : [];
            return read(endpoint, input);
        });
        let journal = '{"version":1,"entries":[]}';
        env.client.getBaseUrl = () => '隔离';
        env.client.readFile = async file => file === PROJECT_SOURCE_REGISTRY_PATH
            ? JSON.stringify({ schemaVersion: 1, projects: [{ projectId, hubBlockId: DOC, bindings: {} }] }) : journal;
        env.client.writeFile = async (_, data) => { journal = String(data); };
        const signer = new WritePreflightSigner(() => Buffer.alloc(32));
        const text = { content: '' };
        const values = ids.map(srcID => ({ srcID, rowID: srcID }));
        vi.spyOn(catalog, 'discoverProjectKnowledgeCatalogs').mockResolvedValue([{ projectId, catalogBlockId: DOC,
            documentId: DOC, avId: DOC, title: '目录', url: '' }]);
        vi.spyOn(av, 'ensurePermissionForAvId').mockResolvedValue({ denied: null, avData: { keyValues: [{ key: { type: 'block' }, values }] } });
        const call = async (extra: object) => payload(await compileMilestone(env.client, env.permMgr, buildDefaultToolConfig(),
            { ...args, ...extra }, new WriteSafetyLedger(env.client), signer, async (tool, input) => {
                if (input.validateOnly) {
                    const state = tool === 'fs' ? (await readKnowledgeFsWriteState(env.client, env.permMgr, input)).summary : undefined;
                    return { preflightState: state && !state.ready ? state.failed.length ? 'blocked' : 'no_change' : 'ready',
                        credentials: { requestId: tool }, ...state };
                }
                if (tool === 'av' && input.action === 'set_cells') {
                    expect(input.cells).toEqual([{ rowID:ids[0], columnID:DOC, valueType:'text', text:'证明' }]);
                    text.content = input.cells[0].text;
                }
                if (tool === 'block') for (const item of input.items) env.attributes.set(item.id, item.attrs);
                if (tool === 'fs') {
                    await handleKnowledgeFsWrite({ ...env, rawArgs: input });
                    values.pop();
                }
                return { transactionState: 'committed', snapshotId: '隔离', nodes: [DOC], id: ids[input.title === '甲' ? 0 : 1] };
            }));
        try {
            const bad = await call({ validateOnly: true, atoms: [{ ...atom('未知'), sourceRef: '$未知' }] });
            expect(bad).toMatchObject({ preflightState: 'blocked', error: { message: expect.stringContaining('找不到本批资料键') } });
            expect(bad.credentials).toBeUndefined();
            const conflict = await call({ validateOnly: true, atoms: [{ ...args.atoms[0], attrs: {
                ...args.atoms[0].attrs, 'custom-source-path': '/另一份原稿' } }, args.atoms[1]] });
            expect(conflict).toMatchObject({ preflightState: 'blocked', error: { message: expect.stringContaining('custom-source-path') } });
            const plan = await call({ validateOnly: true });
            const failed = await call(plan.credentials);
            expect(failed).toMatchObject({ transactionState: 'unknown', delta: { passed: false, sources: { added: 2, verified: 1 } } });
            expect(env.attributes.get(plan.atomIds[0])).toMatchObject({ 'custom-source-id': ids[1], 'custom-source-range': '第二节' });
            values.push({ srcID: ids[1], rowID: ids[1] });
            const saved = env.children.get(plan.atomIds[0])!;
            saved.markdown = '人工改动。';
            const interrupted = await call(plan.credentials);
            expect(interrupted.stages).toContainEqual(expect.objectContaining({ stage:'atoms', status:'committed', verification:'pending' }));
            expect(interrupted.error.message).toContain('正文');
            saved.markdown = args.atoms[0].markdown;
            const done = await call(plan.credentials);
            expect(done).toMatchObject({ transactionState: 'committed', delta: { passed: true, atoms: { added: 2, linkedToNewSources: 2 } } });
            expect(await call(plan.credentials)).toMatchObject({ replayed: true, delta: done.delta, sourceIds: ids });
            expect(env.write).toHaveBeenCalledTimes(1);
            // 同批原子事后补视图，不重发正文，行号与块号刻意不同。
            const view = { atomView: { avID: DOC, blockID: DOC }, sources: [],
                atoms: plan.atomIds.map((id: string, i: number) => {
                    const { name, 'custom-source-id': source } = env.attributes.get(id)!;
                    return { ...atom(name), attrs: { ...atom(name).attrs, 'custom-source-id': source, 'custom-source-path': '/同一原稿',
                        'custom-source-range':'第二节' }, ...(i === 0 && { viewCells: { '角色':'证明' } }) };
                }) };
            vi.mocked(av.ensurePermissionForAvId).mockResolvedValue({ denied:null, avData: { keyValues:[
                { key:{ type:'block' }, values:plan.atomIds.map((srcID: string, i: number) => ({ srcID, rowID:ids[i] })) },
                { key:{ type:'text', name:'角色', id:DOC }, values:[{ blockID:ids[0], text }] },
            ] } });
            const preview = await call({ ...view, validateOnly:true });
            expect(preview.atomView).toEqual({ missingRows:0, pendingCellsOnExistingRows:1 });
            const applied = await call({ ...view, ...preview.credentials });
            expect(applied).toMatchObject({ transactionState:'committed', atomView:{ verifiedRows:2, verifiedCells:1 } });
            text.content = '已有独立内容';
            expect(await call({ ...view, validateOnly:true })).toMatchObject({
                preflightState:'blocked', error:{ message:expect.stringContaining('单元格冲突') },
            });
            expect(env.write).toHaveBeenCalledTimes(1);
        } finally { vi.restoreAllMocks(); }
    });

    it('核对已登记原稿的完整段落，阻断丢失定义的证据转述，允许带一致定义的公式及唯一性表述', async () => {
        const env = fixture();
        const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sisyphus-proof-')));
        const relativePath = 'original.md';
        const filename = path.join(root, relativePath);
        const source = '这里定义 $w_f \\equiv A_f(1-\\rho_f)\\rho_f$。\n\n所以多视图联合使用 $w_f$。\n';
        const hash = 'sha256:' + createHash('sha256').update(source).digest('hex');
        vi.stubEnv('SIYUAN_MCP_HOST_ID', 'host-proof-test');
        try {
            writeFileSync(filename, source);
            env.client.readFile = async file => file === MCP_TOOLS_CONFIG_API_PATH ? '' : file === PROJECT_SOURCE_REGISTRY_PATH
                ? JSON.stringify({ schemaVersion: 1, projects: [{
                    projectId: 'joint-study', sourceKind: 'directory', hubBlockId: DOC,
                    bindings: { 'host-proof-test': { workspaceRoot: root, revision: 'registered' } },
                    manifest: { revision: 'registered', entries: [{ relativePath, hash }] },
                }] }) : '';
            const read = env.read.getMockImplementation()!;
            env.read.mockImplementation(async (endpoint, args) => {
                if (endpoint === '/api/block/getDocInfo') return { id: DOC, rootID: DOC, name: '目录' };
                if (endpoint === '/api/system/getWorkspaces') return [];
                return read(endpoint, args);
            });
            const rawArgs = {
                action: 'write_atoms', path: PATH, batchId: '证据核验',
                atoms: [{
                    markdown: '联合式保留 $w_f$ 且全局唯一。',
                    attrs: { name: 'joint-proof', 'custom-atom-type': 'claim', 'custom-knowledge-project-id': 'joint-study',
                        'custom-derivation-mode': 'paraphrased', 'custom-verification-status': 'evidence-verified',
                        'custom-verification-axes': 'symbolic', 'custom-verification-evidence': '复核证明',
                        'custom-source-path': filename, 'custom-source-range': 'L3' },
                    artifactDigests: [{ relativePath, sha256: hash }],
                }],
            };
            const rejected = await readKnowledgeFsWriteState(env.client, env.permMgr, rawArgs);
            expect(rejected.summary).toMatchObject({ ready: false, failed: [{
                diagnostics: [{ code: 'formula_definition_dropped', severity: 'error', symbols: ['w_f'] }],
            }] });
            expect(env.write).not.toHaveBeenCalled();
            rawArgs.atoms[0].attrs['custom-symbol-defs'] = JSON.stringify({ w_f: 'A_f(1-\\rho_f)\\rho_f' });
            const valid = await readKnowledgeFsWriteState(env.client, env.permMgr, rawArgs);
            expect(valid.summary).toMatchObject({ ready: true, failed: [] });
            expect(valid.summary).not.toHaveProperty('formulaDiagnostics');
        } finally {
            vi.unstubAllEnvs();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('执行核验可引用其他已登记项目的当前产物，修改实际文件后预检拒绝', async () => {
        const env = fixture();
        const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sisyphus-external-proof-')));
        const relativePath = 'result.json';
        const absolutePath = path.join(root, relativePath);
        const content = '{"result":42}';
        const sha256 = createHash('sha256').update(content).digest('hex');
        vi.stubEnv('SIYUAN_MCP_HOST_ID', 'host-proof-test');
        try {
            writeFileSync(absolutePath, content);
            env.client.readFile = async file => file === PROJECT_SOURCE_REGISTRY_PATH
                ? JSON.stringify({ schemaVersion: 1, projects: [{
                    projectId: 'other-project', sourceKind: 'directory', hubBlockId: DOC,
                    bindings: { 'host-proof-test': { workspaceRoot: root, revision: 'registered' } },
                    manifest: { revision: 'registered', entries: [{ relativePath }] },
                }] }) : '';
            const read = env.read.getMockImplementation()!;
            const session = '20261121123000-session';
            env.read.mockImplementation(async (endpoint, args) => {
                if (endpoint === '/api/block/getDocInfo') return { id: DOC, rootID: DOC, name: '目录' };
                if (endpoint === '/api/system/getWorkspaces') return [];
                if (endpoint === '/api/attr/getBlockAttrs' && args.id === session) return {
                    'custom-provenance-kind': 'session', 'custom-provenance-schema': '1',
                    'custom-provenance-project-id': 'owner-project', 'custom-provenance-session-id': 'test-session',
                    'custom-provenance-session-key': 'session-key', 'custom-provenance-provider': 'other',
                    'custom-provenance-first-seen-at': '2026-12-01T00:00:00.000Z',
                };
                return read(endpoint, args);
            });
            const rawArgs = { action: 'write_atoms', path: PATH, batchId: '跨项目复算', atoms: [{
                markdown: '复算结果为 42。',
                attrs: { name: 'external-proof', 'custom-atom-type': 'evidence', 'custom-source-path': absolutePath,
                    'custom-knowledge-project-id': 'owner-project', 'custom-verification-status': 'execution-verified',
                    'custom-verification-evidence': '复算记录', 'custom-verification-context': session,
                    'custom-verification-axes': 'numeric' },
                externalArtifactDigests: [{ absolutePath, sha256, commandSummary: '复算并生成结果', exitCode: 0 }],
            }] };
            expect((await readKnowledgeFsWriteState(env.client, env.permMgr, rawArgs)).summary).toMatchObject({ ready: true, failed: [] });
            writeFileSync(absolutePath, '{"result":36}');
            expect((await readKnowledgeFsWriteState(env.client, env.permMgr, rawArgs)).summary).toMatchObject({
                ready: false, failed: [{ error: expect.stringContaining('跨项目产物 SHA-256 不匹配') }],
            });
        } finally {
            vi.unstubAllEnvs();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('接受渲染等价的回读排版并报告警告，继续拒绝正文变化', async () => {
        const env = fixture();
        const original = '**结论 `code` 示例**：正文。';
        const formatted = '**结论** **`code`** **示例** ：正文。';
        const read = env.read.getMockImplementation()!;
        env.read.mockImplementation(async (endpoint, args) => {
            if (endpoint === '/api/lute/md2html' && [original, formatted].includes(args.markdown)) {
                const source = args.markdown === original;
                const body = source ? '<strong>结论 <code>code</code> 示例</strong>：正文。'
                    : '<strong>结论</strong> <strong><code>code</code></strong> <strong>示例</strong> ：正文。';
                const id = source ? '20261121123000-abcd123' : '20261121123000-abcd456';
                return { html: `<p id="${id}" updated="20261121123000">${body}</p>\n` };
            }
            return read(endpoint, args);
        });
        const write = env.write.getMockImplementation()!;
        env.write.mockImplementationOnce(async (endpoint, args) => {
            await write(endpoint, args);
            for (const child of env.children.values()) child.markdown = formatted;
        });
        const rawArgs = { action: 'write_atoms', path: PATH, batchId: '格式', atoms: [atom('format', original)] };
        const result = payload(await handleKnowledgeFsWrite({ ...env, rawArgs }));
        expect(result).toMatchObject({ success: true, changed: true, warnings: ['normalized_by_lute'] });
        env.children.get(result.ids[0])!.markdown = formatted.replace('正文', '另有正文');
        expect((await readKnowledgeFsWriteState(env.client, env.permMgr, rawArgs)).summary).toMatchObject({
            ready: false, failed: [{ index: 0, id: result.ids[0] }],
        });
    });

    it('单次提交正文和属性，按稳定块 ID 对账并续写缺少的一项', async () => {
        const env = fixture();
        const rawArgs = { action: 'write_atoms', path: PATH, batchId: '首轮',
            atoms: [{ ...atom('first'), itemKey: 'a' }, { ...atom('second'), itemKey: 'b' }] };
        const before = await readKnowledgeFsWriteState(env.client, env.permMgr, rawArgs);
        expect(before.summary.plannedIds).toHaveLength(2);
        await expect(handleKnowledgeFsWrite({ ...env, rawArgs: { ...rawArgs, [VERIFIED_WRITE_STATE_HASH]: 'stale' } }))
            .rejects.toMatchObject({ code: 'state_changed' });
        expect(env.write).not.toHaveBeenCalled();
        const first = payload(await handleKnowledgeFsWrite({ ...env, rawArgs: { ...rawArgs, [VERIFIED_WRITE_STATE_HASH]: before.hash } }));
        expect(first.ids).toEqual(before.summary.plannedIds);
        expect(first.rolledBack).toBe(false);
        expect(env.write).toHaveBeenCalledTimes(1);
        expect(env.attributes.get(first.ids[0])?.['custom-verification-status']).toBe('draft');
        env.children.delete(first.ids[1]);
        env.attributes.delete(first.ids[1]);
        const reordered = { ...rawArgs, atoms: [...rawArgs.atoms].reverse() };
        const resume = await readKnowledgeFsWriteState(env.client, env.permMgr, reordered);
        expect(resume.summary.plannedIds).toEqual([first.ids[1]]);
        expect(resume.summary.identityBasis).toBe('itemKey');
        expect(payload(await handleKnowledgeFsWrite({ ...env, rawArgs: reordered })).ids).toEqual([...first.ids].reverse());
        expect(env.write.mock.calls[1][1].data).not.toContain(first.ids[0]);
        expect(payload(await handleKnowledgeFsWrite({ ...env, rawArgs })).changed).toBe(false);
        expect(env.write).toHaveBeenCalledTimes(2);
        const mutated = { ...rawArgs, mode: 'bestEffort', atoms: [
            { ...rawArgs.atoms[0], markdown: '改动已提交原子。' }, { ...atom('third'), itemKey: 'c' },
        ] };
        expect((await readKnowledgeFsWriteState(env.client, env.permMgr, mutated)).summary).toMatchObject({
            ready: false, failed: [{ index: 0, id: first.ids[0], itemKey: 'a' }],
        });
        expect((await handleKnowledgeFsWrite({ ...env, rawArgs: mutated })).isError).toBe(true);
        expect(env.write).toHaveBeenCalledTimes(2);
    });

    it('追加回执丢失时按批次标记和属性确认落盘，未核实正文单独报告', async () => {
        const env = fixture();
        const write = env.write.getMockImplementation()!;
        env.write.mockImplementationOnce(async (endpoint, args) => {
            await write(endpoint, args);
            const [first] = env.children.values();
            first.markdown += '\u200b';
            throw new WriteOutcomeUnknownError(APPEND, '连接中断');
        });
        const rawArgs = { action: 'write_atoms', path: PATH, batchId: '落盘', atoms: [atom('first'), atom('second')] };
        const { summary } = await readKnowledgeFsWriteState(env.client, env.permMgr, rawArgs);
        const result = payload(await handleKnowledgeFsWrite({ ...env, rawArgs }));
        expect(result).toMatchObject({
            success: true, changed: true, ready: false, plannedIds: [], failed: [], ids: summary.plannedIds,
            verification: 'identity-and-attribute-readback', bodyUnverifiedIds: [summary.plannedIds[0]],
        });
        expect(env.write).toHaveBeenCalledTimes(1);
    });

    it('拒绝读取不可写目标的子块，atomic 遇到非段落不写入，bestEffort 明确报告跳过项', async () => {
        const rawArgs = { action: 'write_atoms', path: PATH, batchId: '语法', atoms: [atom('valid'), atom('invalid', '# 标题')] };
        const denied = fixture(false);
        await expect(readKnowledgeFsWriteState(denied.client, denied.permMgr, rawArgs)).rejects.toMatchObject({ code: 'permission_denied' });
        expect(denied.read.mock.calls.some(([ep]) => ep === READ)).toBe(false);
        const env = fixture();
        const rejected = await readKnowledgeFsWriteState(env.client, env.permMgr, rawArgs);
        expect(rejected.summary).toMatchObject({ ready: false, failed: [{ index: 1 }] });
        const atomic = await handleKnowledgeFsWrite({ ...env, rawArgs });
        expect(atomic.isError).toBe(true);
        expect(env.write).not.toHaveBeenCalled();
        const partial = payload(await handleKnowledgeFsWrite({ ...env, rawArgs: { ...rawArgs, mode: 'bestEffort' } }));
        expect(partial).toMatchObject({ success: true, partial: true, ids: rejected.summary.plannedIds, failed: [{ index: 1 }] });
        expect(env.write).toHaveBeenCalledTimes(1);
    });
});

it('编译事件包含原子和关系，关系反查延迟仅续验，重试不写第二次', async () => {
    const env = fixture();
    const projectId = 'audit', eventId = '20261121123000-evt0001', sessionId = '20261121123000-ses0001';
    const args = { action: 'compile_milestone', projectId, milestone: '三项', path: PATH,
        atoms: ['甲', '乙'].map(itemKey => ({ ...atom(itemKey), itemKey })),
        relations: [{ fromId: '$甲', toId: '$乙', kind: 'derived-from', evidence: '来自先前记录。' }],
        progress: { eventId: '三项', operation: '编译', workstream: '主线', occurredAt: '2026-01-01T00:00:00Z',
            sourceSession: { provider: 'codex', captureMethod: 'explicit', sessionId } } };
    let journal = '{"version":1,"entries":[]}', indexed: string[] = [], events = 0;
    env.attributes.set(DOC, {});
    env.client.getBaseUrl = () => '隔离';
    env.client.readFile = async key => key === PROJECT_SOURCE_REGISTRY_PATH
        ? JSON.stringify({ schemaVersion: 1, projects: [{ projectId, hubBlockId: DOC, bindings: {} }] }) : journal;
    env.client.writeFile = async (_, data) => { journal = String(data); };
    const signer = new WritePreflightSigner(() => Buffer.alloc(32));
    const read = env.read.getMockImplementation()!, write = env.write.getMockImplementation()!;
    env.write.mockImplementation(async (endpoint, input) => {
        if (endpoint !== '/api/sqlite/flushTransaction') await write(endpoint, input);
    });
    env.read.mockImplementation(async (endpoint, input) => {
        if (endpoint === '/api/block/getDocInfo') return { id: DOC, rootID: DOC, name: '目录' };
        const stmt = String(input?.stmt);
        if (stmt.includes('expected.column1')) return indexed.map(def_block_id => ({ block_id: eventId, def_block_id }));
        if (stmt.includes('FROM refs')) return [...env.children.keys()].slice(0,2).map(def_block_id => ({ def_block_id }));
        if (stmt.includes('AS atom_type')) return [...env.children.keys()].map(id => ({ id, box: NOTEBOOK, atom_type: 'evidence' }));
        return read(endpoint, input);
    });
    const call = async (extra: object) => payload(await compileMilestone(env.client, env.permMgr, buildDefaultToolConfig(),
        { ...args, ...extra }, new WriteSafetyLedger(env.client), signer, async (tool, input) => {
            if (input.validateOnly) {
                const state = tool === 'fs' ? (await readKnowledgeFsWriteState(env.client, env.permMgr, input)).summary : undefined;
                return { preflightState: 'ready', credentials: { requestId: tool }, ...state };
            }
            if (tool === 'fs') await handleKnowledgeFsWrite({ ...env, rawArgs: input });
            if (tool === 'provenance') {
                events++;
                indexed = [...input.targetAtomIds.slice(0, 2), sessionId];
                env.attributes.set(eventId, { 'custom-provenance-project-id': projectId, 'custom-provenance-event-id': '三项', 'custom-progress-workstream': '主线',
                    'custom-provenance-target-atom-ids': JSON.stringify(input.targetAtomIds) });
                return { transactionState: 'committed', event: { blockId: eventId, verification: {
                    status: 'committed_but_verification_deferred', referencedSessionBlockIds: [sessionId] } } };
            }
            return { transactionState: 'committed', snapshotId: '隔离', nodes: [DOC] };
        }));
    const bad = await call({ validateOnly: true, relations: [{ ...args.relations[0], fromId: '$无' },
        { ...args.relations[0], kind: 'supports' }] });
    expect(bad.relationErrors).toMatchObject([{ index: 0, field: 'fromId' }, { index: 1, field: 'kind' }]);
    const plan = await call({ validateOnly: true });
    expect(plan.error?.message).toBeUndefined();
    const waiting = await call(plan.credentials);
    expect(waiting.error?.message).toContain('事件引用仍待核验');
    expect(waiting.eventTargetIds).toEqual([...plan.atomIds, ...waiting.relationIds]);
    indexed.push(waiting.relationIds[0]);
    expect(await call(plan.credentials)).toMatchObject({ transactionState: 'committed', writeExecuted: false });
    expect(events).toBe(1);
});
