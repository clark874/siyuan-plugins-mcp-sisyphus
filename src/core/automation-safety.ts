import { createHash } from 'node:crypto';
import type { SiYuanClient } from '../api/client';
import type { PermissionManager } from './permissions';
import { hashWriteState } from './write-safety-hash';
import { requireKernel389 } from '../api/system';
import { createErrorResult, type ToolResult } from '../tools/internal/shared';
import { createSemanticError } from '../tools/internal/validation';
import { escapeSqlString, resolveDocumentContextById, type ResolvedDocumentContext } from '../tools/internal/context';

type RecordValue = Record<string, any>;
interface View { id: string; automations?: { spec?: number; rules?: RecordValue[] }; keyValues?: RecordValue[] }
const nodeID = /^\d{14}-[a-z0-9]{7}$/;
const writableTypes = new Set(['block', 'text', 'number', 'date', 'checkbox', 'select', 'mSelect', 'url', 'email', 'phone']);

function deny(message: string): never {
    throw createSemanticError('permission_denied', message, 'automation_scope_denied');
}

async function supportsAutomation(client: SiYuanClient): Promise<boolean> {
    const version = await client.requestRead<string>('/api/system/version');
    const matched = /^(\d+)\.(\d+)\.(\d+)(?:$|[-+])/.exec(String(version));
    if (!matched) deny('无法确认内核自动化能力，已停止写入。');
    const [major, minor, patch] = matched.slice(1).map(Number);
    return major > 3 || major === 3 && (minor > 8 || minor === 8 && patch >= 7);
}

// 仅缓存规则摘要。文件时间只有秒级精度，不能作为授权凭据。权限、镜像、字段和绑定均按本次请求检查。
const viewPath = '/data/storage/av';
interface RuleIndexEntry { digest: string; view: View }
const ruleIndexes = new WeakMap<SiYuanClient, Map<string, RuleIndexEntry>>();

async function readRuleEntry(client: SiYuanClient, id: string, expected?: string, previous?: RuleIndexEntry): Promise<RuleIndexEntry> {
    const path = `${viewPath}/${id}.json`;
    // 原始摘要包含可能存在的 UTF-8 字节序标记，先校验字节，再解码规则。
    const text = expected ? await client.readFileBinary(path) : await client.readFile(path);
    const digest = createHash('sha256').update(text).digest('hex');
    if (expected && digest !== expected) deny('数据库定义发生变化，请重新预检。');
    if (previous?.digest === digest) return previous;
    const view: View = JSON.parse(typeof text === 'string' ? text : new TextDecoder('utf-8', { fatal: true }).decode(text));
    if (!view || view.id !== id) deny('数据库索引在检查期间变化，请重新预检。');
    return { digest, view: { id, automations: view.automations } };
}

async function readViews(client: SiYuanClient) {
    const views = new Map<string, View>();
    const encrypted = new Map<string, boolean>();
    if (!await supportsAutomation(client)) return { views, encrypted, verify: undefined };
    const { notebooks } = await client.requestRead<{ notebooks: RecordValue[] }>('/api/notebook/lsNotebooks');
    if (!Array.isArray(notebooks)) deny('无法完整枚举自动化所属笔记本，已停止写入。');
    for (const notebook of notebooks) {
        if (notebook.encrypted === true) encrypted.set(notebook.id, notebook.unlocked === true && !notebook.closed);
    }
    // 内核按加密边界选择收集规则索引，并拒绝跨边界规则。这里只枚举普通规则。
    const directory = async () => {
        type Entry = { name: string; isDir: boolean; avSHA256?: string };
        const entries = await client.requestRead<Entry[]>('/api/file/readDir', { path: viewPath, avSHA256: true }).catch(error => {
            if (error instanceof Error && error.message === 'SiYuan API error: 404 - path does not exist') return [];
            throw error;
        });
        if (!Array.isArray(entries)) deny('无法完整读取普通笔记本的自动化索引，已停止写入。');
        const manifest = new Map<string, string | undefined>();
        for (const entry of entries) {
            const id = entry.name.slice(0, -5);
            if (entry.isDir || !entry.name.endsWith('.json') || !nodeID.test(id)) continue;
            if (manifest.has(id)) deny('数据库清单存在重复项，请重新预检。');
            const digest = entry.avSHA256;
            if (digest !== undefined && (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))) {
                deny('无法核验数据库内容摘要。');
            }
            manifest.set(id, digest);
        }
        return manifest;
    };
    const manifest = await directory();
    const previous = ruleIndexes.get(client);
    const next = new Map<string, RuleIndexEntry>();
    const pending: string[] = [];
    for (const [id, digest] of manifest) {
        const cached = previous?.get(id);
        // 只有内核本次提供的完整内容摘要才可免读。3.9.1 原版不提供此字段。
        if (cached && digest === cached.digest) next.set(id, cached);
        else pending.push(id);
    }
    for (let i = 0; i < pending.length; i += 4) {
        const chunk = pending.slice(i, i + 4);
        const results = await Promise.all(chunk.map(id => readRuleEntry(client, id, manifest.get(id), previous?.get(id))));
        chunk.forEach((id, j) => next.set(id, results[j]));
    }
    const verify = async () => {
        const after = await directory();
        if (after.size !== manifest.size || [...manifest].some(([id, digest]) => !after.has(id) || after.get(id) !== digest)) {
            deny('数据库清单发生变化，请重新预检。');
        }
    };
    for (const id of manifest.keys()) views.set(id, next.get(id)!.view);
    ruleIndexes.set(client, next);
    return { views, encrypted, verify };
}

function requireOrdinaryWrite(notebook: string, encrypted: ReadonlyMap<string, boolean>): void {
    if (!encrypted.has(notebook)) return;
    throw createSemanticError('permission_denied', encrypted.get(notebook)
        ? '无法完整核验该加密笔记本的数据库自动化范围，请在思源内操作。'
        : '目标加密笔记本已锁定。', encrypted.get(notebook) ? 'encrypted_automation_unverified' : 'encrypted_notebook_locked');
}

export async function readAutomationStateHash(client: SiYuanClient, targetIds: string[] = []): Promise<string | undefined> {
    // 旧客户端模拟对象没有执行期拦截能力；真实客户端始终经过同一检查。
    if (typeof client.withWriteGuard !== 'function') return undefined;
    const { views, encrypted, verify } = await readViews(client);
    if (encrypted.size) for (const id of targetIds) {
        if (!nodeID.test(id)) continue;
        requireOrdinaryWrite(id, encrypted);
        const context = await resolveDocumentContextById(client, id).catch(() => null);
        if (context) requireOrdinaryWrite(context.notebook, encrypted);
    }
    await verify?.();
    return hashWriteState([...views].map(([id, view]) => ({ id, config: view.automations ?? null })).sort((a, b) => a.id.localeCompare(b.id)));
}

async function requireNotebook(permMgr: PermissionManager, notebook: string, required: 'read' | 'write'): Promise<void> {
    if (!notebook || !(required === 'write' ? permMgr.canWrite(notebook) : permMgr.canRead(notebook))) {
        deny(`自动化涉及的笔记本 ${notebook || '未知'} 缺少${required === 'write' ? '写入' : '读取'}权限，未提交内容修改。`);
    }
}

/** 一个定义可由多个镜像共享，派生修改必须获得所有存续镜像的授权。 */
async function requireView(client: SiYuanClient, permMgr: PermissionManager, id: string): Promise<void> {
    if (!nodeID.test(id)) deny('自动化目标数据库标识无效。');
    const mirrors = await client.requestRead<{ refDefs: Array<{ refID?: string }> }>('/api/av/getMirrorDatabaseBlocks', { avID: id });
    const rows = await client.requestRead<Array<{ id: string }>>('/api/query/sql', {
        stmt: `SELECT id FROM blocks WHERE type = 'av' AND (markdown LIKE '%${escapeSqlString(id)}%' OR ial LIKE '%${escapeSqlString(id)}%') LIMIT 10001`,
    });
    if (!Array.isArray(rows) || rows.length > 10000) deny('数据库镜像范围无法完整解析，已停止写入。');
    const ids = new Set([...(mirrors.refDefs ?? []).map(row => row.refID), ...rows.map(row => row.id)].filter((v): v is string => typeof v === 'string' && nodeID.test(v)));
    let found = false;
    for (const blockID of ids) {
        const { dom } = await client.requestRead<{ dom: string }>('/api/block/getBlockDOM', { id: blockID });
        if (!dom?.includes('data-type="NodeAttributeView"') || !dom.includes(`data-av-id="${id}"`)) continue;
        const context = await resolveDocumentContextById(client, blockID);
        await requireNotebook(permMgr, context.notebook, 'write');
        found = true;
    }
    if (!found) deny('自动化目标数据库没有可验证的镜像归属，已停止写入。');
}

async function validateConfig(client: SiYuanClient, permMgr: PermissionManager, avID: string, config: RecordValue, views?: Map<string, View>): Promise<void> {
    const readDefinition = async (id: string): Promise<View> => {
        if (!views?.has(id)) return (await client.requestRead<{ av: View }>('/api/av/getAttributeView', { id })).av;
        const view: View = JSON.parse(await client.readFile(`${viewPath}/${id}.json`));
        if (view?.id !== id || hashWriteState(view.automations) !== hashWriteState(views.get(id)?.automations)) {
            deny('数据库规则在核验期间发生变化，请重新预检。');
        }
        return view;
    };
    const source = await readDefinition(avID);
    if (!source || !Array.isArray(config.rules)) deny('无法解析自动化规则，已停止写入。');
    const spec = config.spec ?? source.automations?.spec ?? 1;
    if (spec > 8) deny('自动化格式高于当前支持范围，未执行写入。');
    const usesNewConditions = config.rules.some(rule => {
        const scope = rule.blockSource;
        return scope && (scope.referenceID || scope.documentDepth !== undefined || scope.includeSelectedDocuments === false
            || scope.attributes?.some((attr: RecordValue) => attr.nameOperator && attr.nameOperator !== 'equals'));
    });
    if (spec > 4 || usesNewConditions) await requireKernel389(client);
    for (const rule of config.rules) {
        if (!rule.enabled) continue;
        if (!['added', 'changed', 'block'].includes(rule.trigger) || !Array.isArray(rule.actions)) deny('启用的自动化规则格式无法验证。');
        if (rule.trigger === 'block') {
            const scope = rule.blockSource;
            if (!scope || !(scope.notebookIDs?.length || scope.documentIDs?.length)) deny('自动收集规则缺少明确来源范围。');
            for (const id of scope.notebookIDs ?? []) await requireNotebook(permMgr, id, 'write');
            for (const id of scope.documentIDs ?? []) {
                const context = await resolveDocumentContextById(client, id);
                await requireNotebook(permMgr, context.notebook, 'write');
            }
            if (scope.referenceID) {
                const reference = await resolveDocumentContextById(client, scope.referenceID);
                await requireNotebook(permMgr, reference.notebook, 'read');
            }
        }
        for (const action of rule.actions) {
            const id = action.target === 'current' ? avID
                : action.target === 'filtered' ? action.avID
                    : action.target === 'related' ? source.keyValues?.find(entry => entry.key?.id === action.relationKeyID)?.key?.relation?.avID : undefined;
            if (!id || !['add', 'edit', 'collect'].includes(action.type)) deny('无法确定自动化动作的写入目标。');
            await requireView(client, permMgr, id);
            const target = id === avID ? source : await readDefinition(id);
            if (!target) deny('自动化目标数据库不存在。');
            for (const [keyID, field] of Object.entries(action.fields ?? {}) as Array<[string, RecordValue]>) {
                const type = target.keyValues?.find(entry => entry.key?.id === keyID)?.key?.type;
                if (!writableTypes.has(type) || field.mode === 'triggerItem') deny('自动化只能写入可验证的文本知识字段，暂不支持关联、资源及计算字段。');
                // 修改绑定主键文本会反写来源块的静态文本属性，不能只校验数据库镜像。
                if (type === 'block' && action.type === 'edit') {
                    for (const entry of target.keyValues ?? []) {
                        if (entry.key?.type !== 'block') continue;
                        for (const value of entry.values ?? []) {
                            const sourceID = value.block?.id;
                            if (typeof sourceID !== 'string' || !sourceID) continue;
                            const context = await resolveDocumentContextById(client, sourceID);
                            await requireNotebook(permMgr, context.notebook, 'write');
                        }
                    }
                }
            }
        }
    }
}

export async function validateAutomationConfig(client: SiYuanClient, permMgr: PermissionManager, avID: string, config: object): Promise<ToolResult | null> {
    try {
        await requireView(client, permMgr, avID);
        await validateConfig(client, permMgr, avID, config);
        return null;
    } catch (error) {
        return createErrorResult(error);
    }
}

function isContentWrite(endpoint: string): boolean {
    return endpoint === '/api/transactions'
        || /^\/api\/block\/(insert|prepend|append|update|delete|move|batch|transfer|fold|unfold)/.test(endpoint)
        || /^\/api\/attr\/(set|batchSet)/.test(endpoint)
        || /^\/api\/filetree\/(create|rename|remove|move|duplicate)/.test(endpoint)
        || endpoint === '/api/search/findReplace' || /^\/api\/tag\/(rename|remove)/.test(endpoint)
        || /^\/api\/av\/(add|remove|set|batchSet|duplicate)/.test(endpoint);
}

/** 在真正发出内容写请求前复查规则，避免新增动作绕过派生写入权限。 */
export async function withAutomationWriteGuard<T>(client: SiYuanClient, permMgr: PermissionManager, execute: () => Promise<T>): Promise<T> {
    if (typeof client.withWriteGuard !== 'function') return execute();
    let attempted = false;
    let rejected: Error | undefined;
    const result = await client.withWriteGuard(async (endpoint, body) => {
        const content = body as RecordValue;
        const createsView = endpoint === '/api/av/renderAttributeView' && content.createIfNotExist === true;
        if (!createsView && !isContentWrite(endpoint)) return;
        try {
            const { views, encrypted, verify } = await readViews(client);
            const operations: RecordValue[] = endpoint === '/api/transactions'
                ? (content.transactions ?? []).flatMap((batch: RecordValue) => batch.doOperations ?? []) : [content];
            const selected = new Set<string>();
            const contexts: ResolvedDocumentContext[] = [];
            // 收集真实请求中的定位符，排除正文/属性中偶然出现的标识。
            const visit = async (value: unknown, key = ''): Promise<void> => {
                if (Array.isArray(value)) { for (const item of value) await visit(item, key); return; }
                if (typeof value === 'string') {
                    if (/^(avID|targetAvID)$/.test(key)) {
                        if (views.has(value)) selected.add(value);
                        else if (encrypted.size && nodeID.test(value)) deny('无法确认目标属于普通数据库。');
                    } else if (/^(notebook|toNotebook)$/.test(key)) {
                        requireOrdinaryWrite(value, encrypted);
                        if (value) contexts.push({ notebook: value, documentId: '', path: '/' });
                    } else if (/^(id|blockID|parentID|previousID|nextID|fromID|fromIDs|toID|srcIDs|refIDs|blockIDs|ids|toPath|paths|fromPaths)$/.test(key)) {
                        const ids = value.match(/\d{14}-[a-z0-9]{7}/g) ?? [];
                        for (const id of ids) {
                            requireOrdinaryWrite(id, encrypted);
                            // 新插入节点尚未建立索引，已有父级或目标笔记本继续限定范围。
                            const context = await resolveDocumentContextById(client, id).catch(() => null);
                            if (context) {
                                requireOrdinaryWrite(context.notebook, encrypted);
                                contexts.push(context);
                            } else if (encrypted.size && key === 'refIDs') {
                                deny('无法确认将改写的实际引用块属于普通笔记本。');
                            }
                        }
                    }
                    return;
                }
                if (!value || typeof value !== 'object') return;
                for (const [child, item] of Object.entries(value)) {
                    if (['undoOperations', 'attrs', 'fields', 'config', 'markdown', 'dom'].includes(child)) continue;
                    await visit(item, child);
                }
            };
            await visit(content);
            // 保存规则本身不执行旧规则；确认载体后仍允许停用不再获授权的普通规则。
            if (operations.length && operations.every(operation => operation.action === 'setAttrViewAutomations')) {
                for (const operation of operations) {
                    await requireView(client, permMgr, operation.avID);
                    await validateConfig(client, permMgr, operation.avID, operation.data, views);
                }
                await verify?.();
                attempted = true;
                return;
            }
            if (endpoint === '/api/filetree/duplicateDoc') {
                // 内核生成同笔记本副本，派生节点尚未有可查的标识。
                const notebooks = new Set(contexts.map(context => context.notebook));
                for (const notebook of notebooks) contexts.push({ notebook, documentId: '', path: '/' });
            }
            if (encrypted.size && !contexts.length && !selected.size && !endpoint.startsWith('/api/tag/')) {
                deny('无法确认本次写入限定在普通笔记本，已停止写入。');
            }
            const globalChange = endpoint.includes('/tag/') || endpoint.includes('/search/')
                || endpoint.endsWith('/transferBlockRef') || operations.some(operation => operation.action === 'swapBlockRef') || !contexts.length;
            for (const [id, view] of views) {
                const rules = view.automations?.rules ?? [];
                const relevant: RecordValue[] = [];
                for (const rule of rules) {
                    if (!rule.enabled) continue;
                    if (rule.trigger !== 'block') { if (selected.has(id)) relevant.push(rule); continue; }
                    let matches = globalChange || !rule.blockSource;
                    for (const context of contexts) {
                        if (rule.blockSource?.notebookIDs?.includes(context.notebook)) matches = true;
                        for (const doc of rule.blockSource?.documentIDs ?? []) {
                            if (context.documentId === doc || context.path.includes(`/${doc}/`)) matches = true;
                            // 新文档只有目标笔记本时保守匹配该笔记本，不扩大到其它笔记本。
                            if (!context.documentId) {
                                const scope = await resolveDocumentContextById(client, doc);
                                if (scope.notebook === context.notebook) matches = true;
                            }
                        }
                    }
                    if (matches) relevant.push(rule);
                }
                if (relevant.length) await validateConfig(client, permMgr, id, { rules: relevant }, views);
            }
            for (const operation of operations) {
                if (operation.action === 'setAttrViewAutomations') await validateConfig(client, permMgr, operation.avID, operation.data, views);
            }
            await verify?.();
            attempted = true;
        } catch (error) {
            rejected = error instanceof Error && 'code' in error ? error
                : createSemanticError('permission_denied', '自动化安全检查未能完成，已停止内容写入，请确认内核与数据库索引后重新预检。', 'automation_scope_unavailable');
            throw rejected;
        }
    }, execute);
    // 处理器可能把异常转成工具错误；多次请求的后续拒绝不能声称零写入。
    if (rejected && attempted) throw rejected;
    return result;
}
