import { readLiveBlockAttrs } from './live-attributes';
import path from 'node:path';
import type { SiYuanClient } from '../api/client';
import * as blockApi from '../api/block';
import { resolveDocumentContextById } from '../tools/internal/context';
import { toEditableMarkdownBlock } from '../tools/internal/kramdown-safe';
import type { PermissionManager } from './permissions';
import { validateKnowledgeRelationMutation } from './knowledge-relations';
import { EVIDENCE_DIGESTS_ATTRIBUTE } from './knowledge-write-contract';
import { checkKnowledgeEvidence, createKnowledgeEvidenceCache, describeKnowledgeProof, EXCERPT_PROOF_ATTRIBUTE,
    EXTERNAL_DIGESTS_ATTRIBUTE, STALE_VERIFICATION_ATTRIBUTE, VERIFICATION_OVERRIDE_ATTRIBUTE } from './knowledge-evidence';
import { PRIOR_ART_DESCRIPTOR_ATTRIBUTES, validatePriorArtDescriptor } from './knowledge-prior-art';
import { validateKnowledgeVerificationDescriptor } from './knowledge-verification';
import { validateKnowledgeUpdateMutation } from './knowledge-update';
import type { KnowledgeVerificationProof } from './types';

export function normalizeAnchorToken(value: string): string {
    return value.normalize('NFKC').trim().toLocaleLowerCase('en-US');
}

const ALLOWED_VERIFICATION_TRANSITIONS: Record<string, Set<string>> = {
    '': new Set(['draft', 'source-checked', 'execution-verified']),
    draft: new Set(['draft', 'source-checked', 'deprecated']),
    'source-checked': new Set(['source-checked', 'execution-verified', 'evidence-verified', 'deprecated']),
    'execution-verified': new Set(['execution-verified', 'evidence-verified', 'deprecated']),
    'evidence-verified': new Set(['evidence-verified', 'deprecated']),
    deprecated: new Set(['deprecated']),
};

export const MANAGED_DOCUMENT_KB_TYPES = new Set(['hub', 'project-hub', 'navigation', 'project-root']);
const DESCRIPTOR_KEYS = ['custom-derivation-mode', 'custom-verification-axes', 'custom-symbol-defs', 'custom-symbol-glossary'];
const PROTECTED_VERIFICATION_KEYS = [EVIDENCE_DIGESTS_ATTRIBUTE, EXTERNAL_DIGESTS_ATTRIBUTE, EXCERPT_PROOF_ATTRIBUTE,
    VERIFICATION_OVERRIDE_ATTRIBUTE, STALE_VERIFICATION_ATTRIBUTE];

export async function readCurrentKnowledgeVerificationBody(client: SiYuanClient, id: string): Promise<string> {
    const actual = await blockApi.getBlockKramdown(client, id);
    if (!actual?.kramdown) throw new Error('无法读取要重验的当前正文。');
    const markdown = toEditableMarkdownBlock({ kramdown: actual.kramdown, type: 'p' });
    if (!markdown.trim() || markdown.length > 16_000 || /[\r\n]/u.test(markdown.trim())) {
        throw new Error('原位重验只适用于不超过 16000 字符的单段原子。');
    }
    return markdown.trim();
}

export async function validateExecutionVerification(
    client: SiYuanClient, permMgr: PermissionManager, attrs: Record<string, string>, verifiedContexts?: Set<string>,
): Promise<void> {
    const source = attrs['custom-source-path']?.trim();
    const evidence = attrs['custom-verification-evidence']?.trim();
    const project = attrs['custom-knowledge-project-id']?.trim();
    const id = attrs['custom-verification-context']?.trim();
    if (!source || (!path.isAbsolute(source) && !path.win32.isAbsolute(source)) || /[\u0000-\u001f]/u.test(source)
        || !evidence || !project || !id || !/^\d{14}-[a-z0-9]{7}$/u.test(id)) {
        throw new Error('一步执行核验需要绝对来源路径、非空核验依据、项目 ID 和已登记会话或事件块 ID（custom-verification-context）。');
    }
    const contextKey = JSON.stringify([project, id]);
    if (verifiedContexts?.has(contextKey)) return;
    const context = await resolveDocumentContextById(client, id);
    if (!permMgr.canRead(context.notebook)) throw new Error('没有核验上下文的读取权限。');
    const proof = await blockApi.getBlockAttrs(client, id);
    const kind = proof['custom-provenance-kind'];
    const registered = kind === 'session'
        ? proof['custom-provenance-session-id'] && proof['custom-provenance-session-key']
            && proof['custom-provenance-provider'] && proof['custom-provenance-first-seen-at']
        : kind === 'event' && proof['custom-provenance-event-id'] && proof['custom-provenance-source-session']
            && proof['custom-provenance-occurred-at'] && proof['custom-progress-workstream'];
    if (!registered || proof['custom-provenance-schema'] !== '1' || proof['custom-provenance-project-id'] !== project) {
        throw new Error('核验上下文须为同一项目已登记的溯源会话或事件。');
    }
    verifiedContexts?.add(contextKey);
}

export async function listManagedDocumentIssues(client: SiYuanClient, id: string, attrs: Record<string, string>): Promise<string[]> {
    const issues: string[] = [];
    if (!attrs.icon?.trim()) issues.push('missing_icon');
    const children = await blockApi.getChildBlocks(client, id);
    if (!children.some(block => ['h', 't', 'av'].includes(block.type))) issues.push('missing_index_anchor');
    return issues;
}

export async function findReadableNameClaimCollisions(
    client: SiYuanClient,
    permMgr: PermissionManager,
    claims: Array<{ id: string; name: string }>,
): Promise<Set<string>> {
    if (!claims.length) return new Set();
    await permMgr.reload();
    if (typeof (permMgr as PermissionManager & { getAll?: () => Record<string, string> }).getAll !== 'function') {
        throw new Error('权限管理器无法提供完整授权范围，name 唯一性校验已失败关闭。');
    }
    const rows = await client.requestRead<unknown[]>('/api/query/sql', {
        stmt: "SELECT id, box, name FROM blocks WHERE COALESCE(name, '') != '' LIMIT 10000",
    });
    if (!Array.isArray(rows) || rows.length >= 10000) {
        throw new Error('无法完整验证 name 唯一性；写入已停止。');
    }
    const names = new Map<string, Set<string>>();
    for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        const item = row as Record<string, unknown>;
        if (typeof item.box !== 'string' || !permMgr.canRead(item.box) || typeof item.name !== 'string' || typeof item.id !== 'string') continue;
        const name = normalizeAnchorToken(item.name);
        const ids = names.get(name) ?? new Set<string>();
        ids.add(item.id);
        names.set(name, ids);
    }
    return new Set(claims.filter(claim => {
        const ids = names.get(normalizeAnchorToken(claim.name));
        return ids && (ids.size > 1 || !ids.has(claim.id));
    }).map(claim => claim.id));
}

export async function validateBlockAttributeMutation(
    client: SiYuanClient,
    permMgr: PermissionManager,
    id: string,
    attrs: Record<string, string>,
    verification?: KnowledgeVerificationProof,
    liveAttrs?: Record<string, string>,
    nameCollisions?: ReadonlySet<string>,
): Promise<Record<string, string>> {
    if (PROTECTED_VERIFICATION_KEYS.some(key => Object.prototype.hasOwnProperty.call(attrs, key))) {
        throw new Error('核验指纹、豁免及过期状态由服务端产生。请使用结构化 verification 提交重验。');
    }
    if (Object.prototype.hasOwnProperty.call(attrs, 'custom-progress-recent-event-id')) {
        throw new Error('未知进度属性 custom-progress-recent-event-id；请使用唯一合法字段 custom-progress-last-event-id。');
    }
    const current = liveAttrs ?? await blockApi.getBlockAttrs(client, id);
    const next = { ...current, ...attrs };

    if (Object.prototype.hasOwnProperty.call(attrs, 'name')) {
        const claim = { id, name: attrs.name };
        if (normalizeAnchorToken(claim.name) && (nameCollisions ?? await findReadableNameClaimCollisions(client, permMgr, [claim])).has(id)) {
            throw new Error(`知识原子 name 与既有可读块冲突：${attrs.name}。`);
        }
    }

    const touchesStatus = Object.prototype.hasOwnProperty.call(attrs, 'custom-verification-status');
    const before = current['custom-verification-status'] || '';
    const after = next['custom-verification-status'];
    const managed = after === 'managed';
    if (DESCRIPTOR_KEYS.some(key => Object.prototype.hasOwnProperty.call(attrs, key)) || verification) validateKnowledgeVerificationDescriptor(next);
    if (PRIOR_ART_DESCRIPTOR_ATTRIBUTES.some(key => Object.prototype.hasOwnProperty.call(attrs, key))
        || Object.prototype.hasOwnProperty.call(attrs, 'custom-verification-axes') || touchesStatus) validatePriorArtDescriptor(next);
    if (after === 'evidence-verified' && !verification && ((touchesStatus && before !== after)
        || [...DESCRIPTOR_KEYS, ...PRIOR_ART_DESCRIPTOR_ATTRIBUTES.slice(0, 3), 'custom-source-path', 'custom-source-range',
            'custom-source-hash', 'custom-knowledge-project-id'].some(key => Object.prototype.hasOwnProperty.call(attrs, key) && attrs[key] !== current[key]))) {
        throw new Error('证据核验及其来源变更须提供 verification，由服务端重新核验正文、来源和产物。');
    }
    if (touchesStatus && before !== after && after === 'execution-verified') {
        await validateExecutionVerification(client, permMgr, next);
    } else if (after === 'execution-verified' && Object.prototype.hasOwnProperty.call(attrs, 'custom-verification-context')) {
        await validateExecutionVerification(client, permMgr, next);
    }
    if (touchesStatus && !(managed ? ['', 'source-checked', 'managed'].includes(before)
        : ALLOWED_VERIFICATION_TRANSITIONS[before]?.has(after))) {
        throw new Error(`非法知识验证状态迁移：${before || 'unset'} -> ${after || 'unset'}。`);
    }
    const touchesVerification = touchesStatus || Object.prototype.hasOwnProperty.call(attrs, 'custom-verification-evidence');
    const touchesAtomMetadata = touchesVerification || Object.prototype.hasOwnProperty.call(attrs, 'custom-atom-type');
    if (managed && (touchesAtomMetadata || Object.prototype.hasOwnProperty.call(attrs, 'custom-kb-type'))) {
        const atomType = next['custom-atom-type'];
        if (atomType && atomType !== 'summary') {
            throw new Error('中枢状态 managed 只兼容 summary 分类；其他原子类型须使用合法的 custom-verification-status。');
        }
        if (!MANAGED_DOCUMENT_KB_TYPES.has(next['custom-kb-type']) || (await resolveDocumentContextById(client, id)).documentId !== id) {
            throw new Error('managed 仅适用于文档根块，且 custom-kb-type 须为 hub、project-hub、project-root 或 navigation。');
        }
        if (touchesStatus && before !== 'managed') {
            const issues = await listManagedDocumentIssues(client, id, next);
            if (issues.length) throw new Error(`中枢／导航尚不符合 managed：${issues.join('、')}。请补图标或标题、表格、数据库索引锚点。`);
        }
        if (attrs['custom-verification-evidence']?.trim()) {
            throw new Error('managed 表示持续维护的中枢或入口，不能提交 custom-verification-evidence 作为核验声明。');
        }
    }
    if (touchesVerification && ['execution-verified', 'evidence-verified'].includes(after) && !next['custom-verification-evidence']?.trim()) {
        throw new Error('强验证状态必须具有非空 custom-verification-evidence；请先提供真实验证证据入口，不能清空现有证据。');
    }
    if (!managed && touchesAtomMetadata && next['custom-atom-type'] && !ALLOWED_VERIFICATION_TRANSITIONS[after]) {
        throw new Error('设置 custom-atom-type 时，目标块必须同时具有合法的 custom-verification-status。');
    }
    if (attrs['custom-progress-kind'] === 'knowledge') {
        throw new Error('custom-progress-kind=knowledge 只能由 provenance.record_event 建立。');
    }
    if (next['custom-progress-role'] === 'event') {
        const required = [
            'custom-progress-project-id',
            'custom-progress-event-id',
            'custom-progress-workstream',
            'custom-progress-kind',
            'custom-progress-occurred-at',
            'custom-progress-provider',
            'custom-progress-session-id',
        ];
        const missing = required.filter((name) => !next[name]);
        if (missing.length > 0) throw new Error(`普通进度事件缺少必要属性：${missing.join(', ')}。`);
    }
    return current;
}

export async function validateBlockAttributeMutations(
    client: SiYuanClient,
    permMgr: PermissionManager,
    items: Array<{ id: string; attrs: Record<string, string>; verification?: KnowledgeVerificationProof }>,
) {
    const completedProjects: string[] = [];
    const verifiedItems: Array<{ id: string; attrs: Record<string, string>; verifiedBody?: string }> = [];
    const evidenceCache = createKnowledgeEvidenceCache();
    const requestedNames = new Map<string, string>();
    const requestedRelations = new Map<string, string>();
    const pendingAttrs = new Map(items.map(item => [item.id, item.attrs]));
    for (const item of items) {
        if (!Object.prototype.hasOwnProperty.call(item.attrs, 'name')) continue;
        const normalized = normalizeAnchorToken(item.attrs.name);
        if (!normalized) continue;
        const previous = requestedNames.get(normalized);
        if (previous && previous !== item.id) {
            throw new Error(`批量属性写入包含重复的知识原子 name：${item.attrs.name}。`);
        }
        requestedNames.set(normalized, item.id);
    }
    const nameCollisions = await findReadableNameClaimCollisions(client, permMgr,
        Array.from(requestedNames, ([name, id]) => ({ id, name })));
    const live = await readLiveBlockAttrs(client, items.map(item => item.id));
    for (const item of items) {
        const current = await validateBlockAttributeMutation(client, permMgr, item.id, item.attrs, item.verification, live[item.id], nameCollisions);
        if (item.verification) {
            const next = { ...current, ...item.attrs };
            const status = next['custom-verification-status'];
            if (!['execution-verified', 'evidence-verified'].includes(status)) {
                throw new Error('结构化 verification 只用于执行核验或证据核验。');
            }
            const context = await resolveDocumentContextById(client, item.id);
            if (!permMgr.canWrite(context.notebook)) throw new Error('没有目标核验原子的写入权限。');
            const proof = describeKnowledgeProof(next, item.verification);
            if (status === 'execution-verified') {
                await validateExecutionVerification(client, permMgr, next);
                if (!proof.external?.length) throw new Error('原位执行重验须提交可独立哈希核对的跨项目产物。');
            }
            const markdown = await readCurrentKnowledgeVerificationBody(client, item.id);
            await checkKnowledgeEvidence(client, permMgr, markdown, next, proof, evidenceCache);
            const obsolete = Object.fromEntries(PROTECTED_VERIFICATION_KEYS.filter(key => current[key]
                && !Object.prototype.hasOwnProperty.call(proof.attributes, key)).map(key => [key, '']));
            verifiedItems.push({ id: item.id, verifiedBody: markdown,
                attrs: { ...item.attrs, ...obsolete, ...proof.attributes, [STALE_VERIFICATION_ATTRIBUTE]: '' } });
        } else {
            verifiedItems.push({ id: item.id, attrs: item.attrs });
        }
        const completedProject = await validateKnowledgeUpdateMutation(client, permMgr, item.id, item.attrs, current);
        if (completedProject) completedProjects.push(completedProject);
        const relation = await validateKnowledgeRelationMutation(client, permMgr, item.id, item.attrs, current, pendingAttrs);
        if (!relation) continue;
        if (requestedRelations.has(relation) && requestedRelations.get(relation) !== item.id) {
            throw new Error('批量属性写入包含相同端点和类型的知识关系。');
        }
        requestedRelations.set(relation, item.id);
    }
    return { completedProjects, items: verifiedItems };
}
