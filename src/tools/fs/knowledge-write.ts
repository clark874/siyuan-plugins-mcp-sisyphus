import { WriteOutcomeUnknownError, type SiYuanClient } from '../../api/client';
import * as blocks from '../../api/block';
import { findReadableNameClaimCollisions, normalizeAnchorToken, validateExecutionVerification } from '../../core/attribute-governance';
import { checkKnowledgeEvidence, createKnowledgeEvidenceCache, describeKnowledgeProof } from '../../core/knowledge-evidence';
import { validateKnowledgeRelationMutation } from '../../core/knowledge-relations';
import { findPriorArtAnchorVariants, readPriorArtAnchors } from '../../core/knowledge-prior-art';
import { ATOM_WRITE_ATTRIBUTES } from '../../core/knowledge-write-contract';
import type { PermissionManager } from '../../core/permissions';
import { FsLinkKnowledgeSchema, FsWriteAtomsSchema } from '../../core/types';
import { VERIFIED_WRITE_STATE_HASH, hashWriteState, writeHashDigest } from '../../core/write-safety-hash';
import { safetyError } from '../../core/write-safety-ledger';
import type { ToolActionHandler } from '../internal/define-tool';
import { resolveFsScopePath } from '../internal/helpers/fs-path';
import { assertSafeBlockReferenceMarkdown, toEditableMarkdownBlock } from '../internal/kramdown-safe';
import { assertMarkdownInput, normalizeMarkdownInputRefs } from '../internal/markdown-input';
import { createJsonResult } from '../internal/shared';
import { applyUiRefresh } from '../internal/ui-refresh';

const BATCH_PLAN_ATTR = 'custom-sisyphus-batch-plan';
const ATOM_ATTRIBUTES = new Set(ATOM_WRITE_ATTRIBUTES);
type AtomInput = ReturnType<typeof FsWriteAtomsSchema.parse>['atoms'][number];
type LinkInput = NonNullable<ReturnType<typeof FsLinkKnowledgeSchema.parse>['links']>[number];

interface WriteItem {
    id: string;
    index: number;
    itemKey?: string;
    markdown: string;
    attrs: Record<string, string>;
    proof?: ReturnType<typeof describeKnowledgeProof>;
}

interface ItemFailure {
    index: number;
    id: string;
    itemKey?: string;
    error: string;
    code?: string;
    diagnostics?: unknown[];
    invalidKeys?: string[];
    allowedKeys?: string[];
    fromAtomType?: string | null;
    toAtomType?: string | null;
    toVerificationStatus?: string | null;
    allowedEndpointPairs?: unknown[];
}

function failedItem(index: number, id: string, error: unknown, itemKey?: string): ItemFailure {
    const details = (error && typeof error === 'object' ? error : {}) as Partial<ItemFailure>;
    return {
        index, id, ...(itemKey !== undefined && { itemKey }),
        error: error instanceof Error ? error.message : String(error),
        ...('code' in details && typeof details.code === 'string' && { code: details.code }),
        ...(details.diagnostics && { diagnostics: details.diagnostics }),
        ...(details.invalidKeys && { invalidKeys: details.invalidKeys, allowedKeys: details.allowedKeys }),
        ...(details.allowedEndpointPairs && { fromAtomType: details.fromAtomType, toAtomType: details.toAtomType,
            toVerificationStatus: details.toVerificationStatus, allowedEndpointPairs: details.allowedEndpointPairs }),
    };
}

function stableId(documentId: string, key: unknown): string {
    const digest = writeHashDigest(hashWriteState([documentId, key]));
    const suffix = (BigInt('0x' + digest) % (36n ** 7n)).toString(36).padStart(7, '0');
    return `${documentId.slice(0, 14)}-${suffix}`;
}

function ialValue(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function encodeItem(item: WriteItem): string {
    const attributes = Object.entries({ id: item.id, ...item.attrs });
    return item.markdown + '\n{: ' + attributes.map(([name, value]) => `${name}="${ialValue(value)}"`).join(' ') + ' }';
}

export function singleParagraph(markdown: string, action: string) {
    assertMarkdownInput(markdown, action);
    if (/[\x00-\x1f\x7f]|\{:[\s\w]|!\[|<\/?[A-Za-z][^>]*>|<!--|\{\{/u.test(markdown)) {
        throw new Error('每条知识记录须是单段 Markdown，属性只能通过 attrs 设置。');
    }
    assertSafeBlockReferenceMarkdown(markdown, action);
    return markdown;
}

// 连续的数学后缀星号可能被内核当成一对强调符；不改写用户正文或既有记录。
export function assertUnambiguousMath(markdown: string) {
    const plain = markdown.replace(/\\.|(\x60+).*?\1|\$\$.*?\$\$|\$[^$]+\$|\*{2,}|\(\(\d{14}-[a-z0-9]{7}.*?\)\)/gu, ' ');
    if ((plain.match(/(?<![a-zA-Z0-9*])[a-zA-Z]\*(?![a-zA-Z0-9])/gu)?.length ?? 0) > 1)
        throw Object.assign(Error('多个数学后缀星号可能被解析成斜体。请改用 D⋆、转义星号或行内公式 $D^*$。'), { code: 'ambiguous_math_asterisk' });
}

export function atomId(documentId: string, batchId: string, index: number, itemKey?: string): string {
    return stableId(documentId, ['atom', batchId, itemKey === undefined ? index : ['itemKey', itemKey]]);
}

function makeAtom(documentId: string, batchId: string, index: number, input: AtomInput): WriteItem {
    const { attrs } = input;
    const invalidKeys = Object.keys(attrs).filter(name => !ATOM_ATTRIBUTES.has(name));
    if (invalidKeys.length) throw Object.assign(new Error(invalidKeys.some(key => key.startsWith('custom-provenance-'))
        ? '溯源属性由 provenance.record_event 回读后自动写入，请删除手填属性并登记本次事件。'
        : 'attrs 包含非知识原子属性。'), { invalidKeys, allowedKeys: ATOM_WRITE_ATTRIBUTES });
    if (Object.values(attrs).some(value => /[\x00-\x1f\x7f]|&(?:[#\w]+);|\\$/u.test(value))) {
        throw new Error('属性值须为单行文本，不能使用 HTML 实体或结尾反斜线。');
    }
    if (!attrs.name?.trim() || !attrs['custom-atom-type']?.trim()) throw new Error('须提供 name 和 custom-atom-type。');
    const status = attrs['custom-verification-status'] ?? 'draft';
    if (!['draft', 'source-checked', 'execution-verified', 'evidence-verified'].includes(status)) {
        throw new Error('新原子仅支持 draft、source-checked、具备溯源上下文的 execution-verified 或带产物摘要的 evidence-verified。');
    }
    const proof = describeKnowledgeProof({ ...attrs, 'custom-verification-status': status }, input);
    const markdown = singleParagraph(input.markdown, 'fs.write_atoms');
    const id = atomId(documentId, batchId, index, input.itemKey);
    const descriptor = { ...attrs, 'custom-verification-status': status, ...proof.attributes };
    return { id, index, ...(input.itemKey !== undefined ? { itemKey: input.itemKey } : {}), markdown, proof, attrs: {
        ...descriptor,
        [BATCH_PLAN_ATTR]: hashWriteState([markdown, descriptor]),
    } };
}

async function markup(client: SiYuanClient, markdown: string): Promise<string> {
    const result = await client.requestRead<{html: string}>('/api/lute/md2html', { markdown, mode: '' });
    if (typeof result?.html !== 'string') throw new Error('思源未返回可验证的 Markdown 渲染。');
    return result.html.trim();
}

async function validateRenderedItems(client: SiYuanClient, items: WriteItem[]): Promise<boolean> {
    if (!items.length) return true;
    const html = await markup(client, items.map(encodeItem).join('\n\n'));
    const ids = [...html.matchAll(/<p\s[^>]*?\bid="(\d{14}-[a-z0-9]{7})"[^>]*>[\s\S]*?<\/p>/gu)].map(match => match[1]);
    const leftover = html.replace(/<p\s[^>]*?\bid="\d{14}-[a-z0-9]{7}"[^>]*>[\s\S]*?<\/p>/gu, '').trim();
    return !leftover && ids.length === items.length && ids.every((id, index) => id === items[index].id);
}

function normalizeRelationAnchors(markdown: string, attrs: Record<string, string>): string {
    // 内核索引及界面刷新会替换这两个服务端生成的锚标题。证据段中的引用和显示文字照原文核对。
    return markdown.replace(
        /^(知识关系：[^。]+。)\(\((\d{14}-[a-z0-9]{7}) '.*?'\)\) → \(\((\d{14}-[a-z0-9]{7}) '.*?'\)\)。/u,
        (original, prefix, fromId, toId) => fromId === attrs['custom-relation-from-id'] && toId === attrs['custom-relation-to-id']
            ? `${prefix}((${fromId} '来源原子')) → ((${toId} '目标原子'))。`
            : original,
    );
}

async function sameMarkdown(client: SiYuanClient, existing: string, proposed: string): Promise<boolean> {
    if (existing === proposed) return true;
    // HTML 预览可能丢掉引用目标和引号类型，不能用它证明静态与动态引用相同。
    const refs = (text: string) => [...text.matchAll(/\(\((\d{14}-[a-z0-9]{7})(?:\s+(['"])(.*?)\2)?\)\)/gu)]
        .map(([, id, quote, anchor]) => [id, quote, quote === '"' ? anchor : null]);
    if (JSON.stringify(refs(existing)) !== JSON.stringify(refs(proposed))) return false;
    const paragraphs = await Promise.all([markup(client, existing), markup(client, proposed)]);
    const normalized = paragraphs.map(html => {
        const body = html.match(/^<p(?:\s+id="\d{14}-[a-z0-9]{7}"\s+updated="\d{14}")?>((?:(?!<\/?p\b)[\s\S])*)<\/p>$/u)?.[1];
        if (body === undefined) return undefined;
        const spaces: number[] = [];
        // Lute 回读可能拆开加粗/斜体中的行内标记，并在全角标点前补一个空格。
        const content = body.replace(/<\/(strong|em)>( *)<\1>/gu, '$2')
            .replace(/(<\/(?:strong|em)>)( *)([，。；：！？、])/gu, (_match, tag, gap, punctuation) => {
                spaces.push(gap.length);
                return tag + punctuation;
            });
        return { content, spaces };
    });
    const [saved, planned] = normalized;
    return Boolean(saved && planned && saved.content === planned.content && saved.spaces.length === planned.spaces.length
        && saved.spaces.every((count, index) => count === planned.spaces[index] || count === planned.spaces[index] + 1));
}

async function prepare(
    client: SiYuanClient,
    permMgr: PermissionManager,
    rawArgs: Record<string, unknown>,
) {
    const relation = rawArgs.action === 'link_knowledge' ? FsLinkKnowledgeSchema.parse(rawArgs) : undefined;
    const batch = relation ? undefined : FsWriteAtomsSchema.parse(rawArgs);
    const scope = await resolveFsScopePath(client, permMgr, relation?.path ?? batch!.path, 'write');
    if (scope.type !== 'document') throw safetyError('invalid_arguments', '请选择可写的既有文档路径。');
    if (!permMgr.canWrite(scope.notebook)) throw safetyError('permission_denied', '目标文档所在笔记本不可写。');
    const mode = batch?.mode ?? 'atomic';
    const items: WriteItem[] = [];
    const failed: ItemFailure[] = [];
    if (relation) {
        const links = relation.links ?? [relation as LinkInput];
        const seen = new Set<string>();
        for (const [index, { fromId, toId, kind, evidence }] of links.entries()) {
            const id = stableId(scope.id, ['relation', fromId, kind, toId]);
            try {
                if (seen.has(id)) throw new Error('同一批不能重复提交相同端点、方向及类型的关系。');
                seen.add(id);
                const markdown = singleParagraph(`知识关系：${kind}。((${fromId} '来源原子')) → ((${toId} '目标原子'))。${evidence}`, 'fs.link_knowledge');
                items.push({ id, index, markdown, attrs: {
                    'custom-relation-kind': kind,
                    'custom-relation-from-id': fromId,
                    'custom-relation-to-id': toId,
                    'custom-relation-status': 'active',
                    [BATCH_PLAN_ATTR]: hashWriteState(markdown),
                } });
            } catch (error) {
                failed.push(failedItem(index, id, error));
            }
        }
    } else {
        const atoms = batch!.atoms;
        const itemKeys = atoms.flatMap(atom => atom.itemKey === undefined ? [] : [atom.itemKey]);
        if (itemKeys.length && (itemKeys.length !== atoms.length || new Set(itemKeys).size !== atoms.length)) {
            throw safetyError('invalid_arguments', '同一原子批次须给每条设置不同的 itemKey，或者全部省略并保留原有次序。');
        }
        const names = new Map<string, number>();
        const verifiedContexts = new Set<string>();
        for (const [index, atom] of atoms.entries()) {
            try {
                const markdown = await normalizeMarkdownInputRefs(client, permMgr, atom.markdown, 'fs.write_atoms', { referenceMode: batch!.referenceMode });
                const item = makeAtom(scope.id, batch!.batchId, index, { ...atom, markdown });
                if (item.attrs['custom-verification-status'] === 'execution-verified') {
                    await validateExecutionVerification(client, permMgr, item.attrs, verifiedContexts);
                }
                const name = normalizeAnchorToken(item.attrs.name);
                if (names.has(name)) throw new Error(`name 与第 ${names.get(name)! + 1} 项重复。`);
                names.set(name, index);
                items.push(item);
            } catch (error) {
                failed.push(failedItem(index, atomId(scope.id, batch!.batchId, index, atom.itemKey), error, atom.itemKey));
            }
        }
    }
    const children = await blocks.getChildBlocks(client, scope.id) as Array<{ id: string; type: string; markdown?: string }>;
    if (!Array.isArray(children)) throw new Error('无法读回目标文档的实时子块。');
    const indexed = new Map(children.map(child => [child.id, child]));
    const attrs = await blocks.batchGetBlockAttrs(client, items.map(item => item.id));
    const reuse: WriteItem[] = [];
    const pending: WriteItem[] = [];
    let normalizedByLute = false;
    let identityConflict = failed.some(item => indexed.has(item.id));
    for (const item of items) {
        const child = indexed.get(item.id);
        if (!child) {
            if (attrs?.[item.id]) {
                failed.push({ index: item.index, id: item.id, itemKey: item.itemKey, error: '稳定块 ID 已被占用，请核对原批次文档。' });
                identityConflict = true;
                continue;
            }
            try { assertUnambiguousMath(item.markdown); }
            catch (error) {
                failed.push(failedItem(item.index, item.id, error, item.itemKey));
                continue;
            }
            pending.push(item);
            continue;
        }
        const saved = attrs?.[item.id];
        const savedMarkdown = child.markdown?.trim() ?? '';
        const existing = relation ? normalizeRelationAnchors(savedMarkdown, item.attrs) : savedMarkdown;
        const contentsMatch = existing && await sameMarkdown(client, existing, item.markdown);
        const changed = Object.keys(item.attrs).filter(key => saved?.[key] !== item.attrs[key]);
        if (child.type !== 'p' || !contentsMatch || changed.length) {
            const reason = child.type !== 'p' ? '块类型' : !contentsMatch ? '正文' : '属性 ' + changed.join('、');
            failed.push({ index: item.index, id: item.id, itemKey: item.itemKey, error: '稳定块已与本批计划不符，请核对' + reason + '及批次顺序。' });
            identityConflict = true;
            continue;
        }
        reuse.push(item);
        normalizedByLute ||= existing !== item.markdown;
    }
    if (relation && items.length && !failed.length) {
        const attrsById = new Map(items.map(item => [item.id, item.attrs]));
        const newIds = new Set(pending.map(item => item.id));
        const relationFailures = await Promise.all(items.map(async item => {
            try {
                await validateKnowledgeRelationMutation(client, permMgr, item.id, item.attrs, {}, attrsById,
                    newIds.has(item.id) ? scope.notebook : undefined, newIds,
                    newIds.has(item.id) ? undefined : scope.notebook);
                return undefined;
            } catch (error) {
                return failedItem(item.index, item.id, error);
            }
        }));
        failed.push(...relationFailures.filter(failure => failure !== undefined));
    }
    if (!relation && pending.length) {
        const collisions = await findReadableNameClaimCollisions(client, permMgr, pending.map(item => ({ id: item.id, name: item.attrs.name })));
        for (let index = pending.length - 1; index >= 0; index--) {
            const item = pending[index];
            if (!collisions.has(item.id)) continue;
            failed.push({ index: item.index, id: item.id, itemKey: item.itemKey, error: `知识原子 name 与既有可读块冲突：${item.attrs.name}。` });
            pending.splice(index, 1);
        }
    }
    const formulaDiagnostics: Array<{ itemIndex: number; diagnostics: unknown[] }> = [];
    const priorArtVariants: Array<{ projectId: string; prefix: string; existingAnchors: string[] }> = [];
    if (!relation && pending.length && (mode === 'bestEffort' || !failed.length)) {
        const cache = createKnowledgeEvidenceCache();
        const anchors = new Map<string, string[]>();
        for (let index = pending.length - 1; index >= 0; index--) {
            const item = pending[index];
            try {
                const diagnostics = await checkKnowledgeEvidence(client, permMgr, item.markdown, item.attrs, item.proof!, cache);
                if (diagnostics.length) formulaDiagnostics.push({ itemIndex: item.index, diagnostics });
                const projectId = item.attrs['custom-knowledge-project-id'];
                const itemAnchors = readPriorArtAnchors(item.attrs['custom-prior-art-anchors']);
                if (projectId && itemAnchors.length) anchors.set(projectId, [...(anchors.get(projectId) ?? []), ...itemAnchors]);
            } catch (error) {
                failed.push(failedItem(item.index, item.id, error, item.itemKey));
                pending.splice(index, 1);
            }
        }
        for (const [projectId, projectAnchors] of [...anchors].slice(0, 12)) {
            const suggestions = await findPriorArtAnchorVariants(client, permMgr, projectId, projectAnchors);
            priorArtVariants.push(...suggestions.map(suggestion => ({ projectId, ...suggestion })));
        }
    }
    if (pending.length && !(await validateRenderedItems(client, pending))) {
        for (let index = pending.length - 1; index >= 0; index--) {
            const item = pending[index];
            if (await validateRenderedItems(client, [item])) continue;
            failed.push({ index: item.index, id: item.id, itemKey: item.itemKey, error: '思源解析结果须恰为一个段落且保留块属性。' });
            pending.splice(index, 1);
        }
        if (pending.length && !(await validateRenderedItems(client, pending))) {
            throw safetyError('invalid_arguments', '这一组原子相邻时被思源合并或重排，请调整 Markdown 后预检。');
        }
    }
    failed.sort((a, b) => a.index - b.index);
    const ids = (entries: WriteItem[]) => entries.map(item => item.id);
    const ready = !identityConflict && pending.length > 0 && (mode === 'bestEffort' || !failed.length);
    return { scope, mode, batchId: batch?.batchId, pending, reuse, failed, ready,
        summary: {
            ...(batch ? { batchId: batch.batchId, identityBasis: batch.atoms[0].itemKey === undefined ? 'position' : 'itemKey' } : {}),
            mode,
            documentId: scope.id,
            plannedIds: ids(pending),
            existingIds: ids(reuse),
            failed,
            ready,
            ...(formulaDiagnostics.length && { formulaDiagnostics: formulaDiagnostics.sort((a, b) => a.itemIndex - b.itemIndex) }),
            ...(priorArtVariants.length && { priorArtVariants }),
            rolledBack: false,
            ...(normalizedByLute && { warnings: ['normalized_by_lute'] }),
        },
    };
}

/** 预检与执行共享计划，稳定块 ID 同时作为中断后的核对清单。 */
export async function readKnowledgeFsWriteState(client: SiYuanClient, permMgr: PermissionManager, args: Record<string, unknown>) {
    const plan = await prepare(client, permMgr, args);
    return {
        hash: hashWriteState(plan.summary),
        targetIds: [plan.scope.id, ...plan.summary.plannedIds, ...plan.summary.existingIds],
        summary: plan.summary,
    };
}

async function observeAtomWrite(client: SiYuanClient, plan: Awaited<ReturnType<typeof prepare>>, appendError?: WriteOutcomeUnknownError) {
    const items = [...plan.reuse, ...plan.pending].sort((left, right) => left.index - right.index);
    const ids = items.map(item => item.id);
    const delays = [0, 100, 200, 400, 800];
    let observed = new Map<string, string | undefined>();
    let lastError: unknown = appendError;
    for (const delay of delays) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        try {
            const [children, attrs] = await Promise.all([
                blocks.getChildBlocks(client, plan.scope.id), blocks.batchGetBlockAttrs(client, ids),
            ]);
            const paragraphs = new Map(children.filter(child => child.type === 'p').map(child => [child.id, child.markdown]));
            observed = new Map(items.filter(item => paragraphs.has(item.id) && attrs?.[item.id]
                && Object.entries(item.attrs).every(([key, value]) => attrs[item.id][key] === value))
                .map(item => [item.id, paragraphs.get(item.id)]));
            if (observed.size === ids.length) break;
        } catch (error) {
            lastError = error;
        }
    }
    const existingIds = ids.filter(id => observed.has(id));
    const summary = { ...plan.summary, plannedIds: [], existingIds, ids: existingIds, ready: false };
    if (observed.size !== ids.length) {
        return { ...createJsonResult({
            ...summary, success: false, unconfirmedIds: ids.filter(id => !observed.has(id)),
            appendAcknowledged: !appendError,
            writeExecuted: plan.pending.some(item => observed.has(item.id)) ? true : null,
            error: {
                type: 'outcome_unknown', message: '部分原子的落盘身份或属性尚未确认。请按原批次及稳定块 ID 核对，切勿换编号或批次盲目重发。',
                ...(lastError instanceof Error && { cause: lastError.message }),
            },
        }), isError: true };
    }

    const bodyUnverifiedIds: string[] = [];
    let normalizedByLute = false;
    const changedBodies = items.filter(item => (observed.get(item.id)?.trim() ?? '') !== item.markdown);
    const savedBodies = changedBodies.length
        ? await blocks.getBlockKramdowns(client, changedBodies.map(item => item.id)).catch(() => undefined)
        : undefined;
    for (const item of changedBodies) {
        const kramdown = savedBodies?.[item.id];
        const saved = (typeof kramdown === 'string'
            ? toEditableMarkdownBlock({ kramdown, type: 'p' })
            : observed.get(item.id) ?? '').trim();
        if (saved === item.markdown) continue;
        // 正文核对与落盘确认分开。有稳定身份和属性的块不能回到待写列表。
        if (saved && await sameMarkdown(client, saved, item.markdown).catch(() => false)) normalizedByLute = true;
        else bodyUnverifiedIds.push(item.id);
    }
    const warnings = [
        ...(normalizedByLute ? ['normalized_by_lute'] : []),
        ...(bodyUnverifiedIds.length ? ['body_readback_unverified'] : []),
        ...(appendError ? ['append_response_unconfirmed'] : []),
    ];
    return applyUiRefresh(client, createJsonResult({
        ...summary, success: true, changed: true, partial: plan.failed.length > 0,
        verification: bodyUnverifiedIds.length ? 'identity-and-attribute-readback' : 'body-and-attribute-readback',
        ...(bodyUnverifiedIds.length && { bodyUnverifiedIds,
            bodyReadbackHint: '这些块已落盘。请按块 ID 核对实际正文，切勿重复追加。',
        }),
        ...(warnings.length && { warnings }),
    }), [{ type: 'reloadProtyle', id: plan.scope.id }]);
}

export const handleKnowledgeFsWrite: ToolActionHandler = async ({ client, permMgr, rawArgs }) => {
    const plan = await prepare(client, permMgr, rawArgs);
    const verifiedHash = (rawArgs as { [VERIFIED_WRITE_STATE_HASH]?: string })[VERIFIED_WRITE_STATE_HASH];
    if (verifiedHash !== undefined && verifiedHash !== hashWriteState(plan.summary)) {
        throw safetyError('state_changed', '知识批次状态在追加前变化，未执行写入。请重新预检。');
    }
    if (!plan.ready) {
        if (plan.failed.length) {
            return { ...createJsonResult({ ...plan.summary, success: false, ids: plan.summary.existingIds,
                error: { type: 'invalid_arguments', message: '批次预检失败，未提交新记录。' } }), isError: true };
        }
        return createJsonResult({ ...plan.summary, success: true, ids: plan.summary.existingIds, changed: false,
            verification: rawArgs.action === 'write_atoms' ? 'body-and-attribute-readback' : 'endpoint-backlink-readback',
        });
    }
    // 整批正文和属性由内核同一次追加操作解析，避免先写孤立正文再逐条设置属性。
    let appendError: WriteOutcomeUnknownError | undefined;
    try {
        await blocks.appendBlock(client, 'markdown', plan.pending.map(encodeItem).join('\n\n'), plan.scope.id);
    } catch (error) {
        if (!(error instanceof WriteOutcomeUnknownError)) throw error;
        appendError = error;
    }
    if (rawArgs.action === 'write_atoms') return observeAtomWrite(client, plan, appendError);

    let observed = plan;
    let lastError: unknown = appendError;
    // 同一次追加的关系共用一次索引同步。同步请求失败时仍按原有方式核对两端引用。
    await client.requestWrite('/api/sqlite/flushTransaction', {}).catch(() => undefined);
    const delays = [0, 100, 200, 400, 800];
    for (const delay of delays) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        try {
            observed = await prepare(client, permMgr, rawArgs);
            if (!observed.pending.length && observed.reuse.length === plan.reuse.length + plan.pending.length
                && !observed.failed.length) {
                return applyUiRefresh(client, createJsonResult({ ...observed.summary, success: true, changed: true,
                    ids: observed.summary.existingIds, partial: observed.failed.length > 0,
                    verification: 'endpoint-backlink-readback',
                }), [{ type: 'reloadProtyle', id: plan.scope.id }]);
            }
        } catch (error) {
            lastError = error;
        }
    }
    if (!observed.pending.length && observed.reuse.length === plan.reuse.length + plan.pending.length
        && observed.failed.length && observed.failed.every(item => item.code === 'index_lag')) {
        // prepare 已核对原块身份、正文、属性和端点，尚未观测到的是引用索引。
        return applyUiRefresh(client, createJsonResult({
            ...observed.summary, failed: [], success: true, changed: true, ids: observed.summary.existingIds,
            verification: 'endpoint-body-readback', indexLagIds: observed.failed.map(item => item.id),
            warnings: ['index_lag'],
        }), [{ type: 'reloadProtyle', id: plan.scope.id }]);
    }
    return { ...createJsonResult({ success: false, ...observed.summary, ids: observed.summary.existingIds,
        error: {
            type: 'readback_mismatch', message: '提交结果尚未完整回读。重新预检同一批次核对稳定块 ID，待结果确定后再补写。',
            ...(lastError instanceof Error && { cause: lastError.message }),
        },
    }), isError: true };
};
