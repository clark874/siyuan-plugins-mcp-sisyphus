import { z } from 'zod';
import type { SiYuanClient } from '../api/client';
import { getBlockAttrs } from '../api/block';
import { querySQL } from '../api/search';
import type { PermissionManager } from './permissions';
import { readProjectSourceState } from './project-sources';
import { ensurePermissionForDocumentId } from '../tools/internal/context';
import { resolveFsScopePath } from '../tools/internal/helpers/fs-path';
import { validateKnowledgeRelationMutation } from './knowledge-relations';
import { readProvenanceEventReferences } from './provenance';

export const KNOWLEDGE_UPDATE_ATTR = 'custom-knowledge-update-ledger';
export const KNOWLEDGE_PROTOCOL = {
    version: 2,
    contractVersion: '1.9',
    skill: 'siyuan',
    reference: 'skill://siyuan/references/recording-contract.md',
} as const;

const BlockId = z.string().regex(/^\d{14}-[a-z0-9]{7}$/);
const SourceVersion = z.object({
    key: z.string().trim().min(1).max(1000),
    revision: z.string().trim().min(1).max(256),
}).strict();
const PendingSource = SourceVersion.extend({
    disposition: z.enum(['pending', 'compiled', 'reused', 'excluded']),
    note: z.string().trim().min(1).max(500).optional(),
    reuseBlockId: BlockId.optional(),
    sourceBlockId: BlockId.optional(),
}).strict().refine(source => source.disposition !== 'excluded' || source.note, '排除来源须记录理由。').refine(source => source.disposition !== 'reused' || source.reuseBlockId, '复用来源须登记既有知识原子。');

const OperationBase = z.object({
    key: z.string().trim().min(1).max(128),
    state: z.enum(['pending', 'verified']),
    targetId: BlockId.optional(),
});
const SourceKey = SourceVersion.shape.key;
const DocumentOperation = OperationBase.extend({
    kind: z.literal('document'),
    state: z.enum(['pending', 'verified', 'voided']),
    sourceKey: SourceKey,
    path: z.string().startsWith('/').max(1000),
    voidReason: z.string().trim().min(1).max(500).optional(),
}).strict();
const RelationOperation = OperationBase.extend({
    kind: z.literal('relation'),
    fromId: BlockId,
    toId: BlockId,
    relationKind: z.string().trim().min(1).max(64),
    state: DocumentOperation.shape.state,
    voidReason: DocumentOperation.shape.voidReason,
    replacementKey: OperationBase.shape.key.optional(),
    replacementTargetId: BlockId.optional(),
}).strict();
const Operation = z.discriminatedUnion('kind', [
    DocumentOperation, RelationOperation,
    OperationBase.extend({ kind: z.literal('catalog'), sourceKey: SourceKey }).strict(),
]);
const VoidedDocument = DocumentOperation.omit({ targetId: true }).extend({
    state: z.literal('voided'),
    voidReason: z.string().trim().min(1).max(500),
});

const VoidedOperation = z.discriminatedUnion('kind', [
    VoidedDocument,
    RelationOperation.omit({ targetId: true }).extend({
        state: z.literal('voided'),
        voidReason: VoidedDocument.shape.voidReason,
        replacementKey: OperationBase.shape.key,
        replacementTargetId: BlockId,
    }),
]);

const LedgerSchema = z.object({
    version: z.literal(1),
    projectId: z.string().trim().min(1).max(256),
    covered: z.array(PendingSource.refine(source => source.disposition !== 'pending', '已覆盖来源必须有处理结果。')),
    voidedOperations: z.array(z.object({
        batchId: z.string().trim().min(1).max(128),
        operation: VoidedOperation,
    }).strict()).optional(),
    pending: z.object({
        batchId: z.string().trim().min(1).max(128),
        workstream: z.string().trim().min(1).max(128),
        phase: z.enum(['sources', 'atoms', 'relations', 'event', 'catalog', 'projection']),
        sources: z.array(PendingSource).min(1),
        atomIds: z.array(BlockId),
        relationIds: z.array(BlockId),
        eventBlockId: BlockId.optional(),
        nextStep: z.string().trim().min(1).max(500),
        operations: z.array(Operation).min(1).max(100).optional(),
    }).strict().optional(),
}).strict().superRefine((ledger, ctx) => {
    for (const list of [ledger.covered, ledger.pending?.sources ?? []]) {
        if (new Set(list.map(item => item.key)).size !== list.length) {
            ctx.addIssue({ code: 'custom', message: '账本存在重复来源键。' });
        }
    }
    const targets = [...(ledger.pending?.atomIds ?? []), ...(ledger.pending?.relationIds ?? [])];
    if (new Set(targets).size !== targets.length) {
        ctx.addIssue({ code: 'custom', message: '账本存在重复对象块。' });
    }
    const operations = ledger.pending?.operations ?? [];
    const sourceKeys = new Set(ledger.pending?.sources.map(source => source.key));
    const replacements = operations.flatMap(item => item.kind === 'relation' && item.replacementTargetId ? [item.replacementTargetId] : []);
    if (new Set(replacements).size !== replacements.length
        || new Set(operations.map(operation => operation.key)).size !== operations.length
        || operations.some(operation => operation.state === 'verified' && !operation.targetId
            || operation.state === 'voided' && !VoidedOperation.safeParse(operation).success
            || operation.state !== 'voided' && ('voidReason' in operation && operation.voidReason !== undefined
                || operation.kind === 'relation' && (operation.replacementKey || operation.replacementTargetId))
            || 'sourceKey' in operation && !sourceKeys.has(operation.sourceKey)
            || operation.kind === 'relation' && operation.fromId === operation.toId)) {
        ctx.addIssue({ code: 'custom', message: '待办键、来源和关系端点须有效。已核验操作须有目标，作废须有理由且无目标，关系替代须明确且唯一。' });
    }
});

type KnowledgeUpdateLedger = z.infer<typeof LedgerSchema>;
type Pending = NonNullable<KnowledgeUpdateLedger['pending']>;
type PendingOperation = z.infer<typeof Operation>;

type Relation = z.infer<typeof RelationOperation>;
function replacementCandidates(plan: Relation, operations: PendingOperation[]) {
    return operations.filter((other): other is Relation => other.kind === 'relation' && other.state === 'verified'
        && other.fromId === plan.fromId && other.toId === plan.toId && other.relationKind !== plan.relationKind);
}

function sameSourceRevision(left: string | undefined, right: string): boolean {
    const sha = /^(?:sha256:)?([a-f0-9]{64})$/i;
    const leftHash = left?.match(sha)?.[1];
    const rightHash = right.match(sha)?.[1];
    return left === right || Boolean(leftHash && rightHash && leftHash.toLowerCase() === rightHash.toLowerCase());
}

function parseLedger(raw: string, projectId?: string): KnowledgeUpdateLedger {
    const ledger = LedgerSchema.parse(JSON.parse(raw));
    if (projectId && ledger.projectId !== projectId) throw new Error('知识更新账本项目不一致。');
    return ledger;
}

export async function readKnowledgeUpdateLedger(client: SiYuanClient, hubBlockId: string, projectId: string) {
    const attrs = await getBlockAttrs(client, hubBlockId);
    const raw = attrs?.[KNOWLEDGE_UPDATE_ATTR];
    if (raw === undefined) return { status: 'not_started' as const, hubBlockId, coveredCount: 0 };
    try {
        const ledger = parseLedger(raw, projectId);
        const operations = ledger.pending?.operations ?? [];
        // 仅读取原账本。端点相同不代表证据含义相同，不能在快照中直接销账。
        const relationReconciliation = operations.flatMap(item => item.kind === 'relation' && item.state === 'pending'
            ? [{ key: item.key, kind: item.relationKind, hasTarget: Boolean(item.targetId),
                candidates: replacementCandidates(item, operations).map(op => ({ key: op.key, kind: op.relationKind })) }] : []);
        return {
            ...(relationReconciliation.length ? { relationReconciliation, requiresSemanticReview: true } : {}),
            status: ledger.pending ? 'pending' as const : 'ready' as const,
            hubBlockId,
            coveredCount: ledger.covered.length,
            ...((ledger.voidedOperations?.length || ledger.pending?.operations?.some(operation => operation.state === 'voided'))
                ? {
                    archivedVoidedOperationCount: ledger.voidedOperations?.length ?? 0,
                    voidedOperations: ledger.pending?.operations?.flatMap(item => item.state === 'voided'
                        ? [{ key: item.key, kind: item.kind, voidReason: item.voidReason }] : []) ?? [],
                } : {}),
            ...(ledger.pending ? {
                batchId: ledger.pending.batchId,
                phase: ledger.pending.phase,
                ...(ledger.pending.operations ? {
                    pendingOperations: ledger.pending.operations.flatMap(({ key, kind, state }) => state === 'pending' ? [{ key, kind }] : []),
                    verifiedOperationCount: ledger.pending.operations.filter(operation => operation.state === 'verified').length,
                } : {}),
            } : {}),
        };
    } catch {
        return { status: 'invalid' as const, hubBlockId };
    }
}

function operationDefinition(operation: PendingOperation) {
    const { state: _state, targetId: _id, ...definition } = operation;
    if ('voidReason' in definition) delete definition.voidReason;
    if (definition.kind === 'relation') {
        delete definition.replacementKey;
        delete definition.replacementTargetId;
    }
    return JSON.stringify(definition);
}

function operationsToVerify(previous: Pending | undefined, next: Pending): PendingOperation[] {
    const before = new Map(previous?.operations?.map(operation => [operation.key, operation]));
    const operations = next.operations ?? [];
    const after = new Map(operations.map(operation => [operation.key, operation]));
    for (const [key, old] of before) {
        const item = after.get(key);
        if (!item || operationDefinition(old) !== operationDefinition(item)
            || old.targetId && item.targetId !== old.targetId
            || old.state === 'verified' && 'sourceKey' in old
                && next.sources.find(source => source.key === old.sourceKey)?.sourceBlockId !== old.targetId
            || old.state === 'verified' && item.state !== 'verified'
            || old.state === 'voided' && JSON.stringify(item) !== JSON.stringify(old)) {
            throw new Error('续接时须保留待办定义、既有目标和回读状态。');
        }
    }
    if (operations.some(operation => !before.has(operation.key) && operation.state !== 'pending')) {
        throw new Error('先记录待核操作，再提交并回读目标。');
    }
    return operations.filter(operation => operation.state === 'verified' && before.get(operation.key)?.state !== 'verified');
}

// 提交替代和关闭批次时均要核对原计划没有落盘，不能以改账覆盖既有实体。
async function verifyRelationVoid(client: SiYuanClient, item: Relation, previous: Pending) {
    const matches = replacementCandidates(item, previous.operations ?? []);
    if (matches.length !== 1 || matches[0].key !== item.replacementKey || matches[0].targetId !== item.replacementTargetId)
        throw new Error('须指定同批已核验、同向同端点且唯一的异类关系。');
    const rows = await querySQL(client, `
        SELECT DISTINCT f.block_id AS id FROM attributes f
        JOIN attributes t ON t.block_id=f.block_id AND t.name='custom-relation-to-id'
        JOIN attributes k ON k.block_id=f.block_id AND k.name='custom-relation-kind'
        WHERE f.name='custom-relation-from-id' AND f.value='${item.fromId}' AND t.value='${item.toId}'
        LIMIT 2`) as { id: string }[];
    if (rows.length !== 1 || rows[0].id !== item.replacementTargetId)
        throw new Error('原关系可能已写入、索引未就绪或候选不唯一，停止替代。');
    return matches[0];
}

async function verifyNewVoids(client: SiYuanClient, permMgr: PermissionManager, projectId: string,
    previous: Pending, next: Pending, covered: KnowledgeUpdateLedger['covered']) {
    for (const item of next.operations ?? []) {
        if (item.state !== 'voided') continue;
        const prior = previous.operations?.find(operation => operation.key === item.key);
        if (prior?.state !== 'pending') continue;
        if (item.kind === 'relation') {
            const replacement = await verifyRelationVoid(client, item, previous);
            await verifyOperations(client, permMgr, projectId, next, [replacement]);
            continue;
        }
        const sourceId = next.sources.find(source => source.key === item.sourceKey)?.sourceBlockId;
        const correct = previous.operations?.find(operation => operation.kind === 'document'
            && operation.state === 'verified' && operation.sourceKey === item.sourceKey && operation.targetId === sourceId);
        if (!correct || prior.targetId) throw new Error('只能作废无目标的误登记文档操作，同一来源须已有通过核验的正文操作。');
        await verifyOperations(client, permMgr, projectId, next, [correct]);
        const located = await resolveFsScopePath(client, permMgr, item.path, 'read');
        if (located.type !== 'document' || !permMgr.canRead(located.notebook) || located.id === sourceId
            || [...covered, ...previous.sources, ...next.sources].some(source => source.sourceBlockId === located.id || source.key === located.id)) {
            throw new Error('待核路径须实际指向未登记为来源的另一份文档。');
        }
        const attrs = await getBlockAttrs(client, located.id);
        if (['source-document', 'source-entry'].includes(attrs['custom-source-role'])) {
            throw new Error('待核路径已有资料文档属性，请核对真实写入和来源登记后再处理。');
        }
    }
}

async function verifyOperations(client: SiYuanClient, permMgr: PermissionManager, projectId: string,
    batch: Pending, operations: PendingOperation[]) {
    const catalogSources: Array<{ id: string; status: string }> = [];
    for (const item of operations) {
        const target = item.targetId!;
        const { denied, context } = await ensurePermissionForDocumentId(client, permMgr, target, 'read');
        if (denied) throw new Error('待办目标不可读，保留批次待续接。');
        if (item.kind === 'relation') {
            const relation = await getBlockAttrs(client, target);
            if (!batch.relationIds.includes(target)
                || relation['custom-relation-from-id'] !== item.fromId
                || relation['custom-relation-to-id'] !== item.toId
                || relation['custom-relation-kind'] !== item.relationKind
                || relation['custom-relation-status'] === 'retired') {
                throw new Error('关系块或端点尚未回读到计划状态。');
            }
            await validateKnowledgeRelationMutation(client, permMgr, target, relation, relation, new Map());
        } else {
            const source = batch.sources.find(entry => entry.key === item.sourceKey);
            if (source?.sourceBlockId !== target || context.documentId !== target
                || (BlockId.safeParse(source.key).success && source.key !== target)) {
                throw new Error('待办所指文档与本批资料标识不一致。');
            }
            if (item.kind === 'document') {
                const located = await resolveFsScopePath(client, permMgr, item.path, 'read');
                const attrs = await getBlockAttrs(client, target);
                if (located.type !== 'document' || located.id !== target
                    || attrs['custom-source-project-id'] !== projectId
                    || !['source-document', 'source-entry'].includes(attrs['custom-source-role'])
                    || ![attrs['custom-source-hash'], attrs['custom-source-revision']].some(value => sameSourceRevision(value, source.revision))) {
                    throw new Error('文档所在位置、项目归属或来源版本尚未回读到计划状态。');
                }
            } else {
                if (!['compiled', 'reused'].includes(source.disposition)) {
                    throw new Error('目录待办须先核对来源的编译或复用状态。');
                }
                catalogSources.push({ id: target, status: source.disposition });
            }
        }
    }
    if (catalogSources.length) {
        const { verifyProjectKnowledgeCatalogBindings } = await import('../tools/project/knowledge-catalog');
        await verifyProjectKnowledgeCatalogBindings(client, permMgr, projectId, batch.workstream, [], catalogSources);
    }
}

export async function validateKnowledgeUpdateMutation(
    client: SiYuanClient,
    permMgr: PermissionManager,
    id: string,
    attrs: Record<string, string>,
    current: Record<string, string>,
): Promise<string | undefined> {
    if (!Object.prototype.hasOwnProperty.call(attrs, KNOWLEDGE_UPDATE_ATTR)) return;
    const next = parseLedger(attrs[KNOWLEDGE_UPDATE_ATTR]);
    const state = await readProjectSourceState(client, next.projectId);
    if (state.record?.hubBlockId !== id) throw new Error('知识更新账本必须保存于已登记的项目中枢。');
    const priorRaw = current[KNOWLEDGE_UPDATE_ATTR];
    const prior = priorRaw === undefined ? undefined : parseLedger(priorRaw, next.projectId);
    const pending = prior?.pending;
    if (pending && next.pending && (pending.batchId !== next.pending.batchId || pending.workstream !== next.pending.workstream)) {
        throw new Error('项目已有未完成知识批次，请先续接该批次。');
    }
    if (!pending && next.pending && next.pending.phase !== 'sources') {
        throw new Error('新知识批次必须先登记来源。');
    }
    if (pending && next.pending) {
        const checkpoint = next.pending;
        if (pending.atomIds.some(id => !checkpoint.atomIds.includes(id))
            || pending.relationIds.some(id => !checkpoint.relationIds.includes(id))
            || (pending.eventBlockId && checkpoint.eventBlockId !== pending.eventBlockId)) {
            throw new Error('续接时必须保留已写入的知识对象和事件。');
        }
        const revisions = new Map(next.pending.sources.map(source => [source.key, source.revision]));
        if (revisions.size !== pending.sources.length || pending.sources.some(source => revisions.get(source.key) !== source.revision)) {
            throw new Error('已开始批次的来源版本固定，新版本须在本批续接后另行处理。');
        }
    }

    const priorCovered = new Map(prior?.covered.map(source => [source.key, JSON.stringify(source)]));
    const nextCovered = new Map(next.covered.map(source => [source.key, JSON.stringify(source)]));
    if ([...priorCovered.keys()].some(key => !nextCovered.has(key))) {
        throw new Error('不能清空既有知识覆盖记录。');
    }
    const closing = pending && !next.pending;
    const archived = prior?.voidedOperations ?? [];
    const closedVoids = closing ? pending.operations?.flatMap(operation => operation.state === 'voided'
        ? [{ batchId: pending.batchId, operation: VoidedOperation.parse(operation) }] : []) ?? [] : [];
    if (JSON.stringify(next.voidedOperations ?? []) !== JSON.stringify([...archived, ...closedVoids])) {
        throw new Error('关账须把本批作废操作原样追加到 voidedOperations，并保留此前作废记录。');
    }
    if (!closing) {
        if (next.covered.some(source => priorCovered.get(source.key) !== nextCovered.get(source.key))) {
            throw new Error('完成批次回读后才能更新来源覆盖版本。');
        }
        if (next.pending) {
            const toVerify = operationsToVerify(pending, next.pending);
            if (toVerify.length) await verifyOperations(client, permMgr, next.projectId, next.pending, toVerify);
            if (pending) await verifyNewVoids(client, permMgr, next.projectId, pending, next.pending, prior?.covered ?? []);
        }
        return;
    }
    if (pending.phase !== 'projection' || pending.sources.some(source => source.disposition === 'pending')) {
        throw new Error('知识批次仍有未验收的来源或步骤。');
    }
    if (pending.operations?.some(operation => operation.state === 'pending')) {
        throw new Error('仍有待核文档、目录或关系操作，保留批次待续接。');
    }
    if (pending.operations?.length) await verifyOperations(client, permMgr, next.projectId, pending,
        pending.operations.filter(operation => operation.state === 'verified'));
    for (const item of pending.operations ?? []) {
        if (item.kind === 'relation' && item.state === 'voided') await verifyRelationVoid(client, item, pending);
    }
    const finished = new Map(pending.sources.map(source => [source.key, JSON.stringify(source)]));
    if (pending.sources.some(source => nextCovered.get(source.key) !== finished.get(source.key))
        || next.covered.some(source => priorCovered.get(source.key) !== nextCovered.get(source.key) && finished.get(source.key) !== nextCovered.get(source.key))) {
        throw new Error('来源覆盖必须与本批已验收的版本一致。');
    }

    const targets = [...pending.atomIds, ...pending.relationIds];
    if (pending.sources.some(source => source.disposition === 'compiled') && !targets.length) {
        throw new Error('标为已编译的来源须有可回读的知识对象。');
    }
    await permMgr.reload();
    for (const source of pending.sources) {
        if (source.disposition !== 'reused') continue;
        const reuseId = source.reuseBlockId!;
        const blocks = await querySQL(client, `SELECT id, box FROM blocks WHERE id='${reuseId}' LIMIT 1`) as { id: string; box: string }[];
        if (!blocks.some(row => row.id === reuseId && permMgr.canRead(row.box))) {
            throw new Error('复用知识原子不可读，保留批次待续接。');
        }
        const atom = await getBlockAttrs(client, reuseId);
        if (atom['custom-knowledge-project-id'] !== next.projectId || !atom['custom-atom-type']
            || ![atom['custom-source-hash'], atom['custom-source-revision']].some(value => sameSourceRevision(value, source.revision))) {
            throw new Error('复用知识原子的项目、类型或来源版本不一致。');
        }
    }
    if (targets.length || pending.eventBlockId) {
        const eventId = pending.eventBlockId;
        if (!eventId) throw new Error('知识对象已经变更，关闭批次前须回读知识事件。');
        const eventRows = await querySQL(client, `SELECT id, box FROM blocks WHERE id='${eventId}'
            AND root_id=(SELECT root_id FROM blocks WHERE id='${id}') LIMIT 1`) as { id: string; box: string }[];
        if (!eventRows.some(row => row.id === eventId && permMgr.canRead(row.box))) {
            throw new Error('知识事件不可读，保留批次待续接。');
        }
        const event = await getBlockAttrs(client, eventId);
        const recorded = JSON.parse(event['custom-provenance-target-atom-ids'] || '[]');
        if (event['custom-provenance-kind'] !== 'event' || event['custom-provenance-schema'] !== '1'
            || event['custom-progress-kind'] !== 'knowledge' || event['custom-progress-schema'] !== '1'
            || event['custom-provenance-project-id'] !== next.projectId
            || event['custom-provenance-event-id'] !== pending.batchId
            || event['custom-progress-workstream'] !== pending.workstream
            || !Array.isArray(recorded) || recorded.length !== targets.length || targets.some(target => !recorded.includes(target))) {
            throw new Error('知识事件与批次、工作线或对象清单不一致。');
        }
        const linked = (await readProvenanceEventReferences(client, new Map([[eventId, targets]]))).get(eventId);
        if (targets.some(target => !linked?.has(target))) throw new Error('知识事件反查引用尚未完整，保留批次待续接。');
    }
    const sourceRows = pending.sources.flatMap(source => {
        if (source.disposition === 'excluded') return [];
        const identity = BlockId.safeParse(source.key);
        if (identity.success && source.sourceBlockId && source.sourceBlockId !== identity.data) {
            throw new Error('思源来源键与已登记的资料块不一致，保留批次待续接。');
        }
        const sourceId = source.sourceBlockId ?? (identity.success ? identity.data : undefined);
        return sourceId ? [{ id: sourceId, status: source.disposition }] : [];
    });
    if (pending.atomIds.length || sourceRows.length) {
        const { verifyProjectKnowledgeCatalogBindings } = await import('../tools/project/knowledge-catalog');
        await verifyProjectKnowledgeCatalogBindings(client, permMgr, next.projectId, pending.workstream, pending.atomIds, sourceRows);
    }
    return next.projectId;
}
