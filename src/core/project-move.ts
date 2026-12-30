import type { SiYuanClient } from '../api/client';
import type { PermissionManager } from './permissions';
import { batchSetBlockAttrs } from '../api/block';
import { querySQLWithMeta } from '../api/search';
import { readProjectHubIds } from './project-sources';
import { validateBlockAttributeMutations } from './attribute-governance';
import { resolveDocumentContextById, escapeSqlString } from '../tools/internal/context';
import { hashWriteState } from './write-safety-hash';
import { safetyError } from './write-safety-ledger';

const owners = ['custom-source-project-id', 'custom-knowledge-project-id'];
const watched = [...owners, 'custom-source-role', 'custom-provenance-project-id', 'custom-avs',
    'custom-relation-from-id', 'custom-relation-to-id', 'custom-relation-kind', 'custom-verification-status',
    'custom-source-path', 'custom-source-hash', 'custom-progress-project-id', 'custom-progress-role',
    'custom-kb-type', 'custom-verification-context'];
const fail = (message: string) => safetyError('project_move_unverified', message);
const quote = (value: string) => `'${escapeSqlString(value)}'`;

async function rows(client: SiYuanClient, sql: string) {
    const result: Record<string, string>[] = [];
    for (;;) {
        const page = await querySQLWithMeta(client, sql + ' LIMIT 256 OFFSET ' + result.length);
        if (page.kernelTruncated || (page.kernelLimit && page.kernelLimit < 256 && page.rows.length >= page.kernelLimit) || result.length + page.rows.length > 50000) throw fail('清单截断或过大，请按子树分批。');
        result.push(...page.rows as Record<string, string>[]);
        if (page.rows.length < 256) return result;
    }
}

async function inventory(client: SiYuanClient, id: string, box: string, hubs?: ReadonlySet<string | undefined>) {
    const root = await resolveDocumentContextById(client, id);
    if (root.notebook !== box || root.documentId !== id || !root.path.endsWith('/' + id + '.sy')) throw fail('原文档或笔记本不符。');
    const path = root.path;
    const scope = `SELECT id FROM blocks WHERE type='d' AND box=${quote(box)} AND (path=${quote(path)} OR instr(path,${quote(path.slice(0,-3) + '/')})=1)`;
    const blocks = await rows(client, `SELECT id,root_id,type,parent_id FROM blocks WHERE root_id IN (${scope}) ORDER BY id`);
    if (hubs && blocks.some(block => hubs.has(block.id))) throw fail('子树包含已登记的项目中枢，不能按资料迁移。');
    const docs = blocks.filter(b => b.type === 'd').map(b => b.id);
    if (!docs.includes(id)) throw fail('未定位完整子树。');
    const refs = await rows(client, `SELECT block_id,def_block_id FROM refs WHERE root_id IN (${scope}) OR def_block_root_id IN (${scope}) ORDER BY block_id,def_block_id`);
    const attrs = await rows(client, `SELECT block_id,name,value FROM attributes WHERE root_id IN (${scope}) AND name IN (${watched.map(quote)}) ORDER BY block_id,name,value`);
    return { path, docs, attrs, digest: hashWriteState({ blocks, refs }), blocks: blocks.length, refs: refs.length };
}

export async function planProjectMove(client: SiYuanClient, perm: PermissionManager, id: string, to: string,
    source: string, target: string, register: boolean) {
    const hubs = await readProjectHubIds(client);
    const from = hubs.get(source);
    if (!from || hubs.get(target) !== to || source === target || id === from) throw fail('请指定不同的已登记项目，目标须为项目中枢。');
    const [src, dst] = await Promise.all([from, to].map(key => resolveDocumentContextById(client, key)));
    const box = src.notebook;
    if (src.documentId !== from || !perm.canDelete(box) || !perm.canWrite(box) || !perm.canRead(box) || dst.notebook !== box || dst.documentId !== to) throw fail('仅支持同一可读写、可删除笔记本中的项目迁移。');
    const inv = await inventory(client, id, box, new Set(hubs.values()));
    if (!inv.path.startsWith(src.path.slice(0,-3) + '/') || inv.docs.includes(to)) throw fail('源树不属于原中枢或存在循环。');
    const roles = new Map(inv.attrs.filter(row => row.name === 'custom-progress-role').map(row => [row.block_id, row.value]));
    const hasSourceRole = new Set(inv.attrs.filter(row => row.name === 'custom-source-role').map(row => row.block_id));
    for (const row of inv.attrs) {
        if ((row.name === 'custom-progress-project-id' || row.name === 'custom-progress-role') && roles.get(row.block_id) !== 'event'
            || row.name === 'custom-kb-type' && ['project-hub', 'project-root'].includes(row.value)) {
            throw fail('子树含项目中枢或进度投影，不能按资料迁移。');
        }
        if (row.name === 'custom-verification-status' && row.value === 'execution-verified') {
            throw fail('子树含项目执行核验记录，请先核对目标项目的核验上下文。');
        }
    }
    const changes = new Map<string, Record<string,string>>();
    for (const attr of inv.attrs) {
        if (!owners.includes(attr.name)) continue;
        if (attr.value !== source) throw fail('子树含其他项目归属，须先核对。');
        changes.set(attr.block_id, {...changes.get(attr.block_id), [attr.name]: target});
    }
    const missing = inv.docs.filter(doc => !changes.get(doc)?.[owners[0]]);
    if (register) for (const doc of missing) {
        changes.set(doc, {...changes.get(doc), [owners[0]]: target,
            ...(!hasSourceRole.has(doc) && {'custom-source-role':'source-document'})});
    }
    const items = [...changes].map(([id,attrs]) => ({id,attrs}));
    if (items.length) await validateBlockAttributeMutations(client,perm,items);
    const summary = { source, target, documents: inv.docs.length, blocks: inv.blocks, references: inv.refs,
        changedBlocks: items.length, missingSources: missing.length, registerMissingSources: register,
        preservedBindings: inv.attrs.filter(row => row.name === 'custom-avs').length };
    return { id, box, destination: dst.path.slice(0,-3) + '/' + id + '.sy', inv, items, summary };
}

export async function finishProjectMove(client: SiYuanClient, perm: PermissionManager, plan: Awaited<ReturnType<typeof planProjectMove>>) {
    const {inv,id,box,items,destination} = plan;
    const expected = new Map(inv.attrs.map(row => [row.block_id + '/' + row.name,row.value]));
    const digest = () => hashWriteState([...expected].sort(([a],[b]) => a.localeCompare(b)));
    async function verify() {
        for (const ms of [0,150,400,1000]) {
            if (ms) await new Promise(resolve => setTimeout(resolve,ms));
            const live = await inventory(client,id,box);
            if (live.path === destination && live.digest === inv.digest && digest() === hashWriteState(live.attrs
                .map(row => [row.block_id + '/' + row.name,row.value]).sort(([a],[b]) => a.localeCompare(b)))) return;
        }
        throw fail('移动后路径、块、引用或归属核对失败，请按恢复点核查，禁止重复移动。');
    }
    await verify();
    if (items.length) {
        await perm.reload();
        if (!perm.canDelete(box) || !perm.canWrite(box) || !perm.canRead(box)) throw fail('移动后权限改变，未改归属。');
        await batchSetBlockAttrs(client,items);
        for (const item of items) for (const [name,value] of Object.entries(item.attrs)) expected.set(item.id + '/' + name,value);
        await verify();
    }
    return { hash: hashWriteState([destination,inv.digest,digest()]), targetIds:inv.docs, summary:plan.summary };
}
