import { withGatewayLock } from './gateway-lock';
import type { SiYuanClient } from '../api/client';
import { readAutomationStateHash, withAutomationWriteGuard } from './automation-safety';
import { createAutoCheckpoint, readCheckpointScope, requiresAutoCheckpoint, type AutoCheckpointReceipt, type CheckpointScope } from './auto-checkpoint';
import { encodeKernelJson, WriteOutcomeUnknownError } from '../api/client';
import { assertMarkdownInput } from '../tools/internal/markdown-input';
import { inspectWriteReferences, markdownWriteFragments, summarizeMarkdownDiff } from './write-diagnostics';
import { normalizeToolArguments } from './argument-aliases';
import { getHPathByID, getPathByID, isDocumentAddressingError } from '../api/document';
import { getRepoTagSnapshots, readRepoTagId, repoTagNames } from '../api/repo';
import * as searchApi from '../api/search';
import { validateBlockAttributeMutations } from './attribute-governance';
import type { PermissionManager } from './permissions';
import { createErrorResult, type ToolResult } from '../tools/internal/shared';
import { stringifyToolJson } from '../tools/internal/json-serialization';
import {
    listDocumentBlocksInTreeOrder,
    readDocumentEditableMarkdown,
} from '../tools/internal/document-kramdown';
import {
    assertExactOrder,
    readDocumentReorderState,
    resolveFsReorderOrder,
} from '../tools/internal/helpers/document-reorder';
import { FS_MOVE_TARGET, getFsPathErrorCode, resolveFsCreateTarget, resolveFsScopePath, type FsMoveVerificationTarget } from '../tools/internal/helpers/fs-path';
import { ensurePermissionForDocumentId } from '../tools/internal/context';
import {
    AGENT_MEMORY_VIRTUAL_PATH,
    isDangerousAction,
    USER_RULES_VIRTUAL_PATH,
    type ToolCategory,
} from './config';
import { hashWriteState, VERIFIED_BLOCK_REPLACE_TARGET, VERIFIED_WRITE_STATE_HASH } from './write-safety-hash';
import {
    WritePreflightSigner,
    type WritePreflightLeaseScope,
} from './write-preflight-lease';
import {
    PRECONDITION_FIELD,
    getActionSafetyPolicy,
    type ActionSafetyPolicy,
} from './write-safety-policy';
import {
    createFreshUuidV7,
    receiptQuery,
    TIMELINE_JOURNAL,
    type TimelineJournal,
    WriteSafetyLedger,
    safetyError,
    stripSafetyFields,
    type WriteLedgerEntry,
} from './write-safety-ledger';

export interface WriteSafetyExecution {
    client: SiYuanClient;
    permMgr: PermissionManager;
    category: ToolCategory;
    action: string;
    args: Record<string, unknown>;
    strictMode: boolean;
    execute(args: Record<string, unknown>): Promise<ToolResult>;
}

interface StateProbe {
    hash: string;
    targetHash?: string;
    targetIds: string[];
    summary: Record<string, unknown>;
}

const READBACK_DELAYS_MS = [50, 100, 200, 400, 800];

/**
 * 进程级修改协调器。HTTP 模式下所有会话共享同一个运行时，
 * 因而该互斥器、预检签名和账本共同构成 Sisyphus 的唯一写入网关。
 */
export class WriteSafetyCoordinator {
    private readonly ledger: WriteSafetyLedger;
    private serial: Promise<void> = Promise.resolve();

    constructor(client: SiYuanClient, private readonly preflightSigner = new WritePreflightSigner()) {
        this.ledger = new WriteSafetyLedger(client);
    }

    async run(execution: WriteSafetyExecution): Promise<ToolResult> {
        const policy = getActionSafetyPolicy(execution.category, execution.action, execution.args);
        if (policy.mode === 'read') return execution.execute(execution.args);
        if (policy.mode === 'external') {
            if (execution.args.validateOnly === true) {
                return writeSafetyFailure(
                    'preflight_unavailable',
                    'This action has an external or local side effect that cannot be verified by the strict write coordinator. Nothing was executed.',
                );
            }
            return addSafetyMetadata(await withAutomationWriteGuard(execution.client, execution.permMgr, () => execution.execute(stripSafetyFields(execution.args))), {
                writeSafetyMode: execution.strictMode ? 'strict' : 'legacy',
                writeSafetyGuaranteed: false,
                reason: 'external_uncontrolled',
            });
        }
        if (!execution.strictMode) {
            if (execution.args.validateOnly === true || isDangerousAction(execution.category, execution.action)) {
                return writeSafetyFailure(
                    'strict_mode_disabled',
                    '此请求需要严格写入模式。未执行目标操作。',
                );
            }
            const execute = () => withAutomationWriteGuard(execution.client, execution.permMgr, () => execution.execute(stripSafetyFields(execution.args)));
            const result = execution.category === 'timeline' ? await this.exclusive(execute) : await execute();
            return addSafetyMetadata(result, {
                writeSafetyMode: 'legacy',
                writeSafetyGuaranteed: false,
            });
        }
        return this.exclusive(() => this.runStrict(execution, policy));
    }

    async compile(client: SiYuanClient, permMgr: PermissionManager, args: Record<string, unknown>, config: import('./config').ToolConfig) {
        const { compileMilestone } = await import('../tools/project/milestone');
        const { TOOL_REGISTRY } = await import('./tool-registry');
        return this.exclusive(() => compileMilestone(client, permMgr, config, args, this.ledger, this.preflightSigner, async (category, input) => {
            const action = String(input.action);
            const policy = getActionSafetyPolicy(category, action, input);
            if (policy.mode !== 'mutation') throw new Error('只能编排已登记的写入动作。');
            const result = await this.runStrict({ client, permMgr, category, action, args: input, strictMode: true,
                execute: safe => TOOL_REGISTRY[category].callTool(client, safe, config[category], permMgr),
            }, policy);
            const data = parseResultObject(result);
            return { ...data, ...(data?.safety as Record<string, unknown>), isError: !!result.isError };
        }));
    }

    private async runStrict(
        execution: WriteSafetyExecution,
        policy: Extract<ActionSafetyPolicy, { mode: 'mutation' }>,
    ): Promise<ToolResult> {
        const result = await this.performStrict(execution, policy);
        const { args } = execution;
        if (args.validateOnly === true && result.isError) {
            return jsonResult({ ...parseResultObject(result), validateOnly: true, ready: false, preflightState: 'blocked' }, true);
        }
        if (result.isError && typeof args.requestId === 'string') {
            const payload = parseResultObject(result);
            const receipt = { requestId: args.requestId, receiptQuery: receiptQuery(args.requestId) };
            return jsonResult({ ...payload, ...receipt,
                ...(isRecord(payload?.error) && { error: { ...payload.error, ...receipt } }) }, true);
        }
        return result;
    }

    private async performStrict(
        execution: WriteSafetyExecution,
        policy: Extract<ActionSafetyPolicy, { mode: 'mutation' }>,
    ): Promise<ToolResult> {
        const { category, action, args, client, permMgr } = execution;
        const validateOnly = args.validateOnly === true;
        const documentRecoveryPoint = category === 'timeline' && action === 'create_node' && args.scope === 'document';
        const checkpointRequired = requiresAutoCheckpoint(category, action);
        const contentArgs = category === 'fs' && action === 'replace' ? normalizeToolArguments(category, args) : args;
        const fragments = markdownWriteFragments(category, action, contentArgs);
        const requestId = typeof args.requestId === 'string' ? args.requestId : '';
        let inspected: Awaited<ReturnType<WriteSafetyLedger['inspect']>> | undefined;
        let signedStateHash: string | undefined;

        if (!validateOnly) {
            if (!requestId) {
                return writeSafetyFailure(
                    'precondition_required',
                    policy.precondition === 'none'
                        ? '此动作可直接提交客户端生成的新鲜 UUIDv7。请在首次调用前保存编号；若宿主无法生成，可用返回的 issuedRequestId 提交。'
                        : '此动作需要 validateOnly=true 签发的预检凭据与 requestId，请先预检。',
                    { issuedRequestId: createFreshUuidV7() },
                );
            }
            try {
                inspected = await this.ledger.inspect(requestId, category, action, args);
            } catch (error) {
                return fromSafetyError(error);
            }
            if (inspected.entry) {
                const { state, result, progress } = inspected.entry;
                const resume = documentRecoveryPoint && progress && (state === 'unknown' || state === 'executing'
                    || (state === 'committed' && result?.transactionState === 'partial'));
                if (!resume) return replayLedgerEntry(inspected.entry);
            }
        }

        let markdownWarnings: Array<ReturnType<typeof assertMarkdownInput>[number] & { blockIndex: number }>;
        try {
            if (category !== 'fs' || action !== 'write') encodeKernelJson('', stripSafetyFields(args));
            markdownWarnings = category === 'fs' && action === 'write_atoms' ? [] : fragments.flatMap(({ markdown, blockIndex }) =>
                assertMarkdownInput(markdown, `${category}.${action}`).map(warning => ({ ...warning, blockIndex })));
        } catch (error) {
            return fromSafetyError(error);
        }
        const diagnostics = async () => ({ ...await inspectWriteReferences(client, permMgr, fragments),
            ...(markdownWarnings.length ? { markdownWarnings: markdownWarnings.slice(0, 50), markdownWarningCount: markdownWarnings.length } : {}) });

        let before: StateProbe | undefined;
        let checkpointScope: CheckpointScope | undefined;
        if (policy.precondition !== 'none') {
            const expectedField = PRECONDITION_FIELD[policy.precondition];
            const expected = args[expectedField] ?? (expectedField === 'expectedStateHash' ? args.expectedHash : undefined);
            if (!validateOnly && (typeof expected !== 'string' || expected.length > 220 || !expected.length)) {
                return writeSafetyFailure(
                    'precondition_required',
                    `请传入预检原样返回的 ${expectedField} 对应凭据。`,
                    { expectedField },
                );
            }
            try {
                before = await probeCurrentState(client, permMgr, category, action, contentArgs, policy);
                if (checkpointRequired) {
                    checkpointScope = await readCheckpointScope(client, permMgr, category, action, contentArgs);
                }
            } catch (error) {
                return fromSafetyError(error);
            }
            const leaseStateHash = checkpointScope ? hashWriteState({ target: before.hash, checkpointScope }) : before.hash;
            const issuedRequestId = validateOnly ? createFreshUuidV7() : requestId;
            const leaseScope: WritePreflightLeaseScope = {
                tool: category,
                action,
                argsHash: inspected?.argsHash ?? hashWriteState(stripSafetyFields(args)),
                targetIds: before.targetIds,
                requestId: issuedRequestId,
                kernelUrl: client.getBaseUrl?.() ?? '',
            };
            if (validateOnly) {
                if (before.summary.ready === false) {
                    const blocked = Array.isArray(before.summary.failed) && before.summary.failed.length > 0;
                    return jsonResult({
                        action, validateOnly: true, writeSafetyMode: 'strict', writeAttempted: false, writeExecuted: false,
                        targetCount: before.targetIds.length, ...before.summary, ...await diagnostics(),
                        preflightState: blocked ? 'blocked' : 'no_change',
                    });
                }
                const issued = this.preflightSigner.issue(leaseScope, leaseStateHash);
                return jsonResult({
                    action,
                    validateOnly: true,
                    writeSafetyMode: 'strict',
                    writeAttempted: false,
                    writeExecuted: false,
                    ready: true, preflightState: 'ready',
                    credentials: { requestId: issuedRequestId, [expectedField]: issued.credential },
                    issuedRequestId,
                    preconditionField: expectedField,
                    [hashResultField(policy.precondition)]: issued.credential,
                    leaseExpiresAt: issued.leaseExpiresAt,
                    targetCount: before.targetIds.length,
                    ...before.summary,
                    ...await diagnostics(),
                    ...(checkpointScope ? { autoCheckpointRequired: true } : {}),
                    ...(checkpointScope?.migration && { projectMove: checkpointScope.migration.summary }),
                });
            }
            const resolved = this.preflightSigner.resolve(leaseScope, expected as string);
            if (!resolved.fullHash) {
                const code = resolved.reason === 'target_modified' ? 'state_changed' : 'preflight_lease_invalid';
                return writeSafetyFailure(code, '预检凭据已失效，未尝试写入。请重新预检并原样使用签发的凭据和编号。', {
                    expectedField, reason: resolved.reason, revalidateRequired: true,
                });
            }
            signedStateHash = resolved.fullHash;
            if (signedStateHash !== leaseStateHash) {
                return writeSafetyFailure('state_changed', '目标在预检后发生变化，未尝试写入。', {
                    reason: 'target_modified',
                    currentHash: leaseStateHash,
                    revalidateRequired: true,
                    ...(before.summary.currentHead ? { diagnostics: [{ code: 'projection_state_changed', currentHead: before.summary.currentHead }] } : {}),
                });
            }
        } else if (validateOnly) {
            if (category === 'timeline' && action === 'create_node') {
                const { prepareTimelineCreate } = await import('../tools/timeline');
                let rejected: ToolResult | null;
                try {
                    ({ denied: rejected } = await prepareTimelineCreate({ client, permMgr, rawArgs: args }));
                } catch (error) {
                    rejected = createErrorResult(error, { tool: category, action, rawArgs: args });
                }
                if (rejected) return jsonResult({
                    ...parseResultObject(rejected), action, success: false, validateOnly: true,
                    writeSafetyMode: 'strict', writeAttempted: false, writeExecuted: false, transactionState: 'rejected',
                }, true);
            }
            if (category === 'block' && action === 'append') {
                const { prepareBlockAppend } = await import('../tools/block/handlers');
                let rejected: ToolResult | undefined;
                try {
                    ({ rejected } = await prepareBlockAppend(client, permMgr, args));
                } catch (error) {
                    rejected = createErrorResult(error, { tool: category, action, rawArgs: args });
                }
                if (rejected) return jsonResult({
                    ...parseResultObject(rejected), action, success: false, validateOnly: true,
                    writeSafetyMode: 'strict', writeAttempted: false, writeExecuted: false, transactionState: 'rejected',
                }, true);
            }
            if (category === 'fs' && action === 'write') {
                try {
                    await checkFsWritePreflight(client, permMgr, args);
                } catch (error) {
                    return fromSafetyError(error);
                }
            }
            const issuedRequestId = createFreshUuidV7();
            return jsonResult({
                action,
                validateOnly: true,
                writeSafetyMode: 'strict',
                writeAttempted: false,
                writeExecuted: false,
                ready: true, preflightState: 'ready', credentials: { requestId: issuedRequestId },
                mutationProtocol: 'request-id-only',
                preflightRequired: false,
                preconditionRequired: false,
                requestIdRequired: true,
                issuedRequestId,
                ...await diagnostics(),
                nextStep: '追加类动作无哈希凭据，首次可直接提交自行生成并保存的新鲜 UUIDv7。已做本次预检可用 issuedRequestId 执行一次，无需填写 expectedHash。',
            });
        }

        const targetIds = before?.targetIds ?? collectTargetSelectors(args);
        const referenceDiagnostics = await diagnostics();
        try {
            await this.ledger.record({
                requestId,
                tool: category,
                action,
                argsHash: inspected!.argsHash,
                targetIds,
                state: 'executing',
            });
        } catch (error) {
            return fromSafetyError(error);
        }

        let autoCheckpoint: AutoCheckpointReceipt | undefined;
        if (checkpointRequired) {
            let failureCode = 'checkpoint_failed';
            try {
                if (!before || !checkpointScope || !signedStateHash) {
                    throw safetyError('checkpoint_scope_unverified', '缺少已验证的恢复范围或写入租约。');
                }
                autoCheckpoint = await createAutoCheckpoint(client, requestId, checkpointScope);
                // 在原写入前落盘恢复回执，进程中断后仍可按同一请求编号取回。
                await this.ledger.record({
                    requestId, tool: category, action, argsHash: inspected!.argsHash, targetIds,
                    state: 'executing', result: { autoCheckpoint },
                });
                failureCode = 'state_changed';
                const scope = await readCheckpointScope(client, permMgr, category, action, contentArgs);
                const current = await probeCurrentState(client, permMgr, category, action, contentArgs, policy);
                if (hashWriteState({ target: current.hash, checkpointScope: scope }) !== signedStateHash) {
                    throw safetyError('state_changed', '创建恢复点期间，目标状态或范围已变化。');
                }
            } catch (error) {

                const message = error instanceof Error ? error.message : String(error);
                try {
                    await this.ledger.record({
                        requestId, tool: category, action, argsHash: inspected!.argsHash, targetIds,
                        state: 'failed_before_execute', result: { code: failureCode, ...(autoCheckpoint ? { autoCheckpoint } : {}) },
                    });
                } catch {
                    // 已有执行中记录继续阻止重放，不影响本次提前停止。
                }
                return writeSafetyFailure(failureCode, `未执行目标写入。${message}`, {
                    requestId, revalidateRequired: true, ...(autoCheckpoint ? { autoCheckpoint } : {}),
                });
            }
        }
        const recovery = autoCheckpoint ? { autoCheckpoint } : {};
        const isKnowledgeWrite = category === 'fs' && (action === 'write_atoms' || action === 'link_knowledge');
        const verifiesExecutionPlan = category === 'project' && (action === 'record_review' || action === 'advance_projection' || action === 'archive_progress' || action === 'sync_mindmap')
            || category === 'file' && (action === 'scan_project_manifest' || action === 'register_project_source')
            || category === 'block' && (action === 'replace' || action === 'patch_table') || isKnowledgeWrite;
        const safeArgs = stripSafetyFields(args);
        if (documentRecoveryPoint) {
            const journal: TimelineJournal = {
                resume: inspected?.entry?.progress,
                save: async progress => {
                    await this.ledger.record({ requestId, tool: category, action, argsHash: inspected!.argsHash,
                        targetIds, state: 'executing', progress });
                },
            };
            Object.assign(safeArgs, { [TIMELINE_JOURNAL]: journal });
        }
        const executionArgs = verifiesExecutionPlan && before
            ? { ...safeArgs, [VERIFIED_WRITE_STATE_HASH]: before.targetHash ?? before.hash,
                ...(before.summary.replaceTargetId ? { [VERIFIED_BLOCK_REPLACE_TARGET]: before.summary.replaceTargetId } : {}) }
            : safeArgs;
        let result: ToolResult;
        try {
            result = await withAutomationWriteGuard(client, permMgr, () => execution.execute(executionArgs));
        } catch (error) {
            await this.recordUnknown(requestId, category, action, inspected!.argsHash, targetIds, error, recovery);

            return writeSafetyFailureAfterAttempt('outcome_unknown', 'The write transport failed after execution began. Do not retry with a new requestId until the target has been inspected.', {
                requestId,
                cause: error instanceof Error ? error.message : String(error),
                ...recovery,
            });
        }

        if (result.isError) {
            const errorType = readHandlerErrorType(result);
            if (['permission_denied', 'validation_error', 'invalid_arguments', 'action_disabled'].includes(errorType)
                || (verifiesExecutionPlan && errorType === 'state_changed')) {

                try {
                    await this.ledger.record({
                        requestId,
                        tool: category,
                        action,
                        argsHash: inspected!.argsHash,
                        targetIds,
                        state: 'failed_before_execute',
                        result: { error: errorType, ...recovery },
                    });
                } catch {
                    // 处理器已经在修改前拒绝；保留其原始错误最有利于调用方处置。
                }
                return addSafetyMetadata(result, {
                    requestId,
                    writeSafetyMode: 'strict',
                    writeAttempted: false,
                    writeExecuted: false,
                    replayed: false,
                    transactionState: 'rejected',
                    ...recovery,
                });
            }
            const observation = isKnowledgeWrite ? parseResultObject(result) : null;
            const writeExecuted = observation?.writeExecuted === true ? true : null;
            await this.recordUnknown(requestId, category, action, inspected!.argsHash, targetIds,
                new Error('handler returned an error after execution began'), recovery, observation ? {
                    writeExecuted,
                    ...Object.fromEntries(['ids', 'unconfirmedIds', 'bodyUnverifiedIds', 'appendAcknowledged']
                        .filter(key => observation[key] !== undefined).map(key => [key, observation[key]])),
                } : {});

            return addSafetyMetadata(result, {
                requestId,
                writeSafetyMode: 'strict',
                writeAttempted: true,
                writeExecuted,
                replayed: false,
                transactionState: 'unknown',
                ...recovery,
                error: { code: 'outcome_unknown', hint: '此 requestId 已登记，不能用于修改后的请求。先回读目标确认实际结果；确需补写时重新预检，使用新签发的 requestId，禁止盲目重试。' },
            });
        }

        let after: StateProbe | undefined;
        const payload = parseResultObject(result);
        const knowledgeReceipt = isKnowledgeWrite && payload?.success === true && Array.isArray(payload.ids)
            && ['body-and-attribute-readback', 'identity-and-attribute-readback', 'endpoint-backlink-readback', 'endpoint-body-readback'].includes(String(payload.verification))
            ? { ids: payload.ids, verification: payload.verification,
                ...(Array.isArray(payload.bodyUnverifiedIds) && { bodyUnverifiedIds: payload.bodyUnverifiedIds }),
                ...(Array.isArray(payload.indexLagIds) && { indexLagIds: payload.indexLagIds }) } : undefined;
        const checksFsAddress = category === 'fs' && (action === 'rm' || action === 'mv') && payload?.virtual !== true;
        const timelineReceipt = documentRecoveryPoint && payload ? {
            ...(Array.isArray(payload.nodes) ? { nodes: payload.nodes, snapshotId: payload.snapshotId } : {
                node: payload.node, documentId: payload.documentId, ...(payload.snapshotId ? { snapshotId: payload.snapshotId } : {}),
            }),
            ...(payload.partialFailure ? { partialFailure: payload.partialFailure } : {}),
        } : undefined;
        try {
            if (checkpointScope?.migration) {
                const { finishProjectMove } = await import('./project-move');
                const plan = checkpointScope.migration;
                after = await withAutomationWriteGuard(client, permMgr, () => finishProjectMove(client, permMgr, plan));
            } else if (checksFsAddress) {
                const target = (result as ToolResult & { [FS_MOVE_TARGET]?: FsMoveVerificationTarget })[FS_MOVE_TARGET];
                after = await probeFsAddressAfterWrite(client, action, payload, target, before);
            } else if (category === 'project' && action === 'record_review' && payload?.verification === 'review-attribute-readback') {
                // 提交后旧版本必然失效。处理器已核对全部写入属性，回执复用实际回读的版本。
                after = { hash:hashWriteState([payload.id,payload.revision]),targetIds,summary:{revision:payload.revision} };
            } else if (knowledgeReceipt) {
                // 知识写入处理器已按稳定块身份回读，不能重新运行含全文等价检查的写前计划。
                after = { hash: payload?.changed === false && before ? before.hash : hashWriteState(knowledgeReceipt),
                    targetIds: [String(payload?.documentId ?? targetIds[0]), ...knowledgeReceipt.ids], summary: {} };
            } else if (timelineReceipt) {
                // 处理器已按文档回读原生属性，避免整个仓库标签或全文二次扫描。
                after = { hash: hashWriteState(timelineReceipt), targetIds, summary: {} };
            } else {
                const postWriteArgs = derivePostWriteProbeArgs(category, action, args, result);
                after = await probePostWriteState(client, permMgr, category, action, postWriteArgs, policy, before);
                await verifyPostWriteSemanticState(client, permMgr, category, action, args);
            }
        } catch (error) {
            await this.recordUnknown(requestId, category, action, inspected!.argsHash, targetIds, error, recovery);

            if (checksFsAddress && isRecord(error) && error.code === 'outcome_unknown') {
                return writeSafetyFailureAfterAttempt('outcome_unknown', '思源已返回写入回执，但暂时无法按文档 ID 确认结果。请先核对当前状态。', {
                    requestId, documentId: payload?.id, cause: error instanceof Error ? error.message : String(error), ...recovery,
                });
            }
            return writeSafetyFailureAfterAttempt('readback_mismatch', 'The write returned, but its result could not be read back. Do not retry automatically.', {
                requestId,
                ...(checksFsAddress ? { documentId: payload?.id } : {}),
                cause: error instanceof Error ? error.message : String(error),
                ...recovery,
            });
        }

        if (before && after.hash === before.hash && expectsObservableChange(category, action, result)) {
            await this.recordUnknown(
                requestId,
                category,
                action,
                inspected!.argsHash,
                targetIds,
                new Error('handler reported a mutation but readback state did not change'),
                recovery,
            );

            return writeSafetyFailureAfterAttempt(
                'readback_mismatch',
                'The handler reported a mutation, but bounded readback did not observe the requested state change. Inspect the target before retrying.',
                { requestId, previousHash: before.hash, resultHash: after.hash, ...recovery },
            );
        }

        const safetyResult = {
            requestId,
            writeSafetyMode: 'strict',
            writeSafetyGuaranteed: true,
            receiptQuery: receiptQuery(requestId),
            ...(timelineReceipt && { resumable: Boolean(timelineReceipt.partialFailure) }),
            writeAttempted: true,
            writeExecuted: true,
            replayed: false,
            transactionState: timelineReceipt?.partialFailure ? 'partial'
                : knowledgeReceipt && payload?.partial === true ? 'partial'
                : before && after.hash === before.hash ? 'no_change' : 'committed',
            previousHash: before?.hash,
            resultHash: after.hash,
            ...(checkpointScope?.migration && { projectMove: after.summary }),
            ...referenceDiagnostics,
            ...recovery,
        };
        try {
            await this.ledger.record({
                requestId,
                tool: category,
                action,
                argsHash: inspected!.argsHash,
                targetIds: after.targetIds.length > 0 ? after.targetIds : targetIds,
                state: 'committed',
                result: category === 'document' && action === 'duplicate'
                    ? { ...safetyResult, copyId: after.targetIds.find(id => id !== args.id) }
                    : { ...safetyResult, ...timelineReceipt, ...knowledgeReceipt,
                        ...(category === 'document' && action === 'create' && typeof payload?.id === 'string' && { id: payload.id }),
                        ...(category === 'provenance' && action === 'record_event' && isRecord(payload?.event) && isRecord(payload.event.verification)
                            && { event: { blockId: payload.event.blockId, verification: { status: payload.event.verification.status,
                                referencedSessionBlockIds: payload.event.verification.referencedSessionBlockIds } } }) },
            });
        } catch (error) {

            const unsuccessfulLedgerCommit = writeSafetyFailureAfterAttempt('outcome_unknown',
                '写入已回读，但幂等账本未能关账。请先核对原回执，勿重新提交。', { requestId, resultHash: after.hash, ...recovery });
            if (!knowledgeReceipt) return unsuccessfulLedgerCommit;
            return jsonResult({ ...parseResultObject(unsuccessfulLedgerCommit), ...knowledgeReceipt,
                writeExecuted: payload?.changed === true, ledgerState: 'commit_unconfirmed' }, true);
        }

        return addSafetyMetadata(result, safetyResult);
    }

    private async recordUnknown(
        requestId: string,
        category: ToolCategory,
        action: string,
        argsHash: string,
        targetIds: string[],
        error: unknown,
        recovery: { autoCheckpoint?: AutoCheckpointReceipt },
        observation: Record<string, unknown> = {},
    ): Promise<void> {
        try {
            await this.ledger.record({
                requestId,
                tool: category,
                action,
                argsHash,
                targetIds,
                state: 'unknown',
                result: {
                    error: error instanceof WriteOutcomeUnknownError ? error.code : 'outcome_unknown',
                    ...recovery,
                    ...observation,
                },
            });
        } catch {
            // 调用方已经收到 outcome_unknown，不应再用次生账本持久化失败覆盖它。
        }
    }

    private async exclusive<T>(work: () => Promise<T>): Promise<T> {
        const previous = this.serial;
        let release!: () => void;
        this.serial = new Promise<void>((resolve) => { release = resolve; });
        await previous;
        try {
            return await withGatewayLock(work);
        } finally {
            release();
        }
    }
}

function derivePostWriteProbeArgs(
    category: ToolCategory,
    action: string,
    args: Record<string, unknown>,
    result: ToolResult,
): Record<string, unknown> {
    const payload = parseResultObject(result);
    if (category === 'document' && action === 'duplicate' && typeof payload?.id === 'string') {
        return { ...args, copyId: payload.id };
    }
    if (category === 'av' && action === 'duplicate' && payload && typeof payload.avID === 'string') {
        return {
            ...args,
            avID: payload.avID,
            ...(typeof payload.blockID === 'string' ? { blockID: payload.blockID } : {}),
        };
    }
    if (category === 'block' && action === 'replace' && typeof payload?.id === 'string') {
        return { ...args, [VERIFIED_BLOCK_REPLACE_TARGET]: payload.targetId ?? payload.id };
    }
    return args;
}

async function probePostWriteState(
    client: SiYuanClient,
    permMgr: PermissionManager,
    category: ToolCategory,
    action: string,
    args: Record<string, unknown>,
    policy: Extract<ActionSafetyPolicy, { mode: 'mutation' }>,
    before: StateProbe | undefined,
): Promise<StateProbe> {
    let after = await probeCurrentState(client, permMgr, category, action, args, policy);
    if (!before || after.hash !== before.hash) return after;

    // 思源部分修改会在二级索引和派生文档树更新前先返回成功。
    // 有界回读轮询可避免把真实提交误判为 no_change，
    // 同时让合法幂等或无变化写入及时结束。
    for (const delay of READBACK_DELAYS_MS) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        after = await probeCurrentState(client, permMgr, category, action, args, policy);
        if (after.hash !== before.hash) break;
    }
    return after;
}

async function probeFsAddressAfterWrite(
    client: SiYuanClient,
    action: 'rm' | 'mv',
    payload: Record<string, unknown> | null,
    target: FsMoveVerificationTarget | undefined,
    before: StateProbe | undefined,
): Promise<StateProbe> {
    const id = payload?.id;
    if (typeof id !== 'string' || (action === 'mv' && !target)) {
        throw safetyError('outcome_unknown', '回执缺少操作前解析的文档身份或目标位置。');
    }
    let lastObservation: 'mismatch' | 'unavailable' = 'unavailable';
    for (const delay of [0, ...READBACK_DELAYS_MS]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        try {
            const exists = await client.requestRead<unknown>('/api/block/checkBlockExist', { id });
            if (typeof exists !== 'boolean') throw safetyError('outcome_unknown', '内核未返回有效的文档存续状态。');
            let actual: unknown = { id, exists };
            let verified = action === 'rm' && !exists;
            if (action === 'mv' && exists && target) {
                const [location, hPath] = await Promise.all([getPathByID(client, id), getHPathByID(client, id)]);
                actual = { id, ...location, hPath };
                verified = location.notebook === target.notebook && location.path === target.path && hPath === target.hPath;
            }
            if (verified) {
                const hash = payload?.changed === false && before ? before.hash : hashWriteState(actual);
                return { hash, targetIds: [id], summary: {} };
            }
            lastObservation = 'mismatch';
        } catch (error) {
            if ((isRecord(error) && error.reason === 'indexUnavailable') || (error instanceof Error && /indexing/i.test(error.message))) {
                lastObservation = 'unavailable';
                continue;
            }
            throw safetyError('outcome_unknown', error instanceof Error ? error.message : String(error));
        }
    }
    if (lastObservation === 'unavailable') throw safetyError('outcome_unknown', '文档位置索引尚未就绪。');
    throw safetyError('readback_mismatch', action === 'rm' ? '有界回读结束时原文档仍存在。' : '有界回读结束时文档未位于指定笔记本、父路径或标题。');
}

async function probeCurrentState(
    client: SiYuanClient,
    permMgr: PermissionManager,
    category: ToolCategory,
    action: string,
    args: Record<string, unknown>,
    policy: Extract<ActionSafetyPolicy, { mode: 'mutation' }>,
): Promise<StateProbe> {
    const probe = await probeCurrentStateWithoutAutomation(client, permMgr, category, action, args, policy);
    if (['av', 'block', 'document', 'fs', 'project', 'tag', 'search'].includes(category)) {
        const automations = await readAutomationStateHash(client, probe.targetIds);
        if (automations !== undefined) {
            probe.targetHash = probe.hash;
            probe.hash = hashWriteState({ target: probe.hash, automations });
        }
    }
    return probe;
}

async function probeCurrentStateWithoutAutomation(
    client: SiYuanClient,
    permMgr: PermissionManager,
    category: ToolCategory,
    action: string,
    args: Record<string, unknown>,
    policy: Extract<ActionSafetyPolicy, { mode: 'mutation' }>,
): Promise<StateProbe> {
    let targetIds = collectTargetSelectors(args);
    let replaceTargetId: string | undefined;
    let replacePreview: unknown;
    const state: Record<string, unknown> = {
        category,
        action,
        selectors: collectStateSelectors(args),
    };

    if ((category === 'fs' || category === 'document') && action === 'reorder') {
        const reorder = await probeDocumentReorderState(client, permMgr, category, args);
        state.reorder = reorder.state;
        targetIds = reorder.targetIds;
    } else if (category === 'fs' && (action === 'write_atoms' || action === 'link_knowledge')) {
        const { readKnowledgeFsWriteState } = await import('../tools/fs/knowledge-write');
        return readKnowledgeFsWriteState(client, permMgr, args);
    } else if (category === 'fs' && (action === 'write' || action === 'replace') && typeof args.path === 'string') {
        const root = await appendFsContentPathState(client, permMgr, action, args.path, state);
        if (root) targetIds = [root];
    } else if (category === 'fs') {
        await appendHumanPathState(client, args, state);
    } else if (category === 'document' && action === 'duplicate' && typeof args.id === 'string') {
        const { readDocumentDuplicateState } = await import('../tools/document/handlers');
        return readDocumentDuplicateState(client, permMgr, args.id, typeof args.copyId === 'string' ? args.copyId : undefined);
    } else if (category === 'av' && action === 'view_configure') {
        const { readAvViewWriteState } = await import('../tools/av/views');
        return readAvViewWriteState(client, permMgr, args);
    } else if (category === 'av' && typeof args.avID === 'string') {
        state.av = await client.requestRead('/api/av/getAttributeView', { id: args.avID });
    } else if (category === 'file' && action === 'scan_project_manifest') {
        const { FileScanProjectManifestSchema } = await import('./types');
        const { readProjectManifestScanState } = await import('./project-sources');
        const { requireProjectSourceAnchorAccess } = await import('../tools/file/handlers');
        return readProjectManifestScanState(client, FileScanProjectManifestSchema.parse(args), {
            authorizeAnchors: requireProjectSourceAnchorAccess(client, permMgr, 'write'),
        });
    } else if (category === 'file' && action === 'register_project_source') {
        const { FileRegisterProjectSourceSchema } = await import('./types');
        const { readProjectSourceRegisterState } = await import('./project-sources');
        const { requireProjectSourceAnchorAccess } = await import('../tools/file/handlers');
        return readProjectSourceRegisterState(client, FileRegisterProjectSourceSchema.parse(args), {
            authorizeAnchors: requireProjectSourceAnchorAccess(client, permMgr, 'write'),
        });
    } else if (category === 'project' && action === 'sync_mindmap') {
        const { readProjectMindmapWriteState } = await import('../tools/project');
        return readProjectMindmapWriteState(client, permMgr, args);
    } else if (category === 'project' && action === 'record_review') {
        const { planResearchReview } = await import('../tools/project/paper-manifest');
        const {hash,targetIds,summary}=await planResearchReview(client,permMgr,args);
        return {hash,targetIds,summary};
    } else if (category === 'project' && action === 'advance_projection') {
        const { readProjectProjectionWriteState } = await import('../tools/project');
        return readProjectProjectionWriteState(client, permMgr, args);
    } else if (category === 'project' && action === 'archive_progress') {
        const { readProjectArchiveWriteState } = await import('../tools/project');
        return readProjectArchiveWriteState(client, permMgr, args);
    } else if (category === 'block' && action === 'patch_table') {
        const { readBlockPatchTableState } = await import('../tools/block/handlers');
        return readBlockPatchTableState(client, permMgr, args);
    } else if (category === 'block' && action === 'replace' && typeof args.id === 'string') {
        replaceTargetId = (args as { [VERIFIED_BLOCK_REPLACE_TARGET]?: string })[VERIFIED_BLOCK_REPLACE_TARGET];
        if (!replaceTargetId) {
            if ((await ensurePermissionForDocumentId(client, permMgr, args.id, 'write')).denied) {
                throw safetyError('permission_denied', '无权预检该块的改动。');
            }
            const { previewBlockReplace } = await import('../tools/block/handlers');
            const preview = await previewBlockReplace(client, permMgr, args);
            replaceTargetId = preview.targetId;
            if (args.validateOnly === true) replacePreview = preview;
        }
        targetIds = [...new Set([...targetIds, replaceTargetId])];
        await appendBlockRows(client, { ...args, ids: targetIds }, state);
    } else if (category === 'block' && action === 'set_attrs') {
        const { BlockSetAttrsSchema } = await import('./types');
        const parsed = BlockSetAttrsSchema.parse(args);
        const items = parsed.items ?? [{ id: parsed.id!, attrs: parsed.attrs!, verification: parsed.verification }];
        await validateBlockAttributeMutations(client, permMgr, items);
        await appendBlockRows(client, args, state);
    } else if (category === 'search' && (action === 'criteria_save' || action === 'criteria_remove')) {
        const name = typeof args.name === 'string' ? args.name : '';
        const criterion = (await searchApi.getCriteria(client)).find((item) => item.name === name);
        state.savedSearchCriterion = criterion ?? { name, missing: true };
        targetIds = [`saved-search:${name}`];
    } else if (category === 'provenance') {
        const { readProvenanceWriteState } = await import('./provenance');
        return readProvenanceWriteState(client, action, args);
    } else if (category === 'timeline') {
        state.timelineTags = action === 'create_node' ? await repoTagNames(client)
            : typeof args.tag === 'string' ? { tag: args.tag, id: await readRepoTagId(client, args.tag) }
            : await getRepoTagSnapshots(client);
        if (typeof args.documentId === 'string' && args.documentId) {
            const blocks = await listDocumentBlocksInTreeOrder(client, args.documentId);
            state.timelineDocument = {
                id: args.documentId,
                blocks,
                markdown: await readDocumentEditableMarkdown(client, args.documentId, blocks),
            };
        }
        await appendBlockRows(client, args, state);
    } else {
        await appendBlockRows(client, args, state);
    }

    enforceNotebookPermission(permMgr, state, targetIds, isDangerousAction(category, action));
    let preview: unknown = replacePreview;
    if (args.validateOnly === true && category === 'fs' && typeof args.path === 'string') {
        const paths = state.fsPaths as Record<string, { rootID?: string; markdown?: string }> | undefined;
        const original = paths?.[args.path];
        if (action === 'write') {
            const prepared = await checkFsWritePreflight(client, permMgr, args);
            if (prepared.type === 'overwrite') {
                if (original?.rootID !== prepared.existing.id || typeof original.markdown !== 'string') {
                    throw safetyError('state_changed', '预检期间文档寻址发生变化，请重新预检。');
                }
                preview = summarizeMarkdownDiff(original.markdown, prepared.markdown);
            } else if (prepared.type === 'create' && original?.rootID) {
                throw safetyError('state_changed', '预检期间文档寻址发生变化，请重新预检。');
            }
        } else if (action === 'replace' && original?.rootID) {
            const { previewFsReplace } = await import('../tools/fs/handlers');
            preview = await previewFsReplace(client, permMgr, original.rootID, args.edit, args.referenceMode as 'preserve' | 'dynamic' | 'static' | undefined);
        }
    }
    if (args.validateOnly === true && category === 'block' && action === 'update') {
        const { checkBlockUpdatePreflight } = await import('../tools/block/handlers');
        await checkBlockUpdatePreflight(client, permMgr, args);
    }
    return {
        hash: hashWriteState(state),
        targetIds,
        summary: { targetCount: targetIds.length, ...(replaceTargetId ? { replaceTargetId } : {}), ...(preview === undefined ? {} : { diffPreview: preview }) },
    };
}

async function checkFsWritePreflight(client: SiYuanClient, permMgr: PermissionManager, args: Record<string, unknown>) {
    const { prepareFsWrite } = await import('../tools/fs/handlers');
    const prepared = await prepareFsWrite(client, permMgr, args);
    if (prepared.type === 'blocked') {
        const error = parseResultObject(prepared.result)?.error;
        const message = isRecord(error) && typeof error.message === 'string' ? error.message : '无法预检文档写入。';
        throw safetyError(readHandlerErrorType(prepared.result) || 'write_safety_failed', message);
    }
    return prepared;
}

async function appendFsContentPathState(
    client: SiYuanClient,
    permMgr: PermissionManager,
    action: 'write' | 'replace',
    path: string,
    state: Record<string, unknown>,
): Promise<string | undefined> {
    const { getVirtualRootFilePath } = await import('../tools/fs/handlers');
    const virtualPath = getVirtualRootFilePath(path);
    if (virtualPath) {
        await appendHumanPathState(client, { path: virtualPath }, state);
        return;
    }
    const destination = action === 'write' ? await resolveFsCreateTarget(client, permMgr, path) : undefined;
    let scope: Awaited<ReturnType<typeof resolveFsScopePath>>;
    try {
        scope = await resolveFsScopePath(client, permMgr, destination?.canonicalPath ?? path, 'write');
    } catch (error) {
        if (!destination || getFsPathErrorCode(error) !== 'not_found') throw error;
        state.fsPaths = { [path]: { notebookID: destination.notebook, hpath: destination.hPath, missing: true } };
        return;
    }
    if (scope.type !== 'document') throw safetyError('invalid_path', '文件内容操作要求使用文档路径。');
    if (!permMgr.canWrite(scope.notebook)) throw safetyError('permission_denied', '该笔记本未允许写入。');
    // 状态凭据和差异预览读取实际目标的实时块树，兼容唯一匹配的简写路径。
    const blocks = await listDocumentBlocksInTreeOrder(client, scope.id);
    state.fsPaths = {
        [path]: {
            notebookID: scope.notebook,
            hpath: scope.hPath,
            rootID: scope.id,
            blocks,
            markdown: await readDocumentEditableMarkdown(client, scope.id, blocks),
        },
    };
    return scope.id;
}

async function probeDocumentReorderState(
    client: SiYuanClient,
    permMgr: PermissionManager,
    category: 'fs' | 'document',
    args: Record<string, unknown>,
): Promise<{ state: Record<string, unknown>; targetIds: string[] }> {
    if (category === 'fs') {
        const path = typeof args.path === 'string' ? args.path : '';
        const orderedPaths = Array.isArray(args.orderedPaths)
            ? args.orderedPaths.filter((value): value is string => typeof value === 'string')
            : [];
        const scope = await resolveFsScopePath(client, permMgr, path, 'write');
        if (scope.type === 'root') {
            throw safetyError('invalid_arguments', 'fs.reorder requires a notebook or parent document path.');
        }
        const parentID = scope.type === 'document' ? scope.id : scope.notebook;
        const current = await readDocumentReorderState(client, scope.notebook, parentID, scope.storagePath);
        const resolved = resolveFsReorderOrder(current, scope.notebookName, orderedPaths);
        return {
            state: {
                ...current,
                requestedPaths: resolved.orderedPaths,
                requestedIDs: resolved.orderedIDs,
            },
            targetIds: [...new Set([scope.notebook, parentID, ...current.children.map((child) => child.id)])].sort(),
        };
    }

    const parentID = typeof args.parentID === 'string' ? args.parentID : '';
    const orderedIDs = Array.isArray(args.orderedIDs)
        ? args.orderedIDs.filter((value): value is string => typeof value === 'string')
        : [];
    const listed = await client.requestRead<{ notebooks?: Array<{ id?: string }> }>('/api/notebook/lsNotebooks');
    const isNotebook = (listed?.notebooks ?? []).some((item) => item.id === parentID);
    let notebook: string;
    let parentPath: string;
    if (isNotebook) {
        notebook = parentID;
        parentPath = '/';
    } else {
        const pathInfo = await client.requestRead<{ notebook?: string; box?: string; path?: string }>('/api/filetree/getPathByID', { id: parentID });
        notebook = pathInfo.notebook || pathInfo.box || '';
        parentPath = pathInfo.path || '';
        const resolvedID = parentPath.split('/').filter(Boolean).at(-1)?.replace(/\.sy$/i, '');
        if (!notebook || !parentPath || resolvedID !== parentID) {
            throw safetyError('invalid_arguments', `parentID must identify a notebook or document root, got "${parentID}".`);
        }
    }
    const current = await readDocumentReorderState(client, notebook, parentID, parentPath);
    assertExactOrder(current.children.map((child) => child.id), orderedIDs, 'orderedIDs');
    return {
        state: { ...current, requestedIDs: orderedIDs },
        targetIds: [...new Set([notebook, parentID, ...current.children.map((child) => child.id)])].sort(),
    };
}

async function appendHumanPathState(
    client: SiYuanClient,
    args: Record<string, unknown>,
    state: Record<string, unknown>,
): Promise<void> {
    const paths = collectPathSelectors(args);
    if (paths.some((path) => path === AGENT_MEMORY_VIRTUAL_PATH || path === USER_RULES_VIRTUAL_PATH)) {
        try {
            state.virtualConfig = await client.readFile('/data/storage/petal/siyuan-plugins-mcp-sisyphus/mcpToolsConfig');
        } catch {
            state.virtualConfig = '';
        }
    }
    const physicalPaths = paths.filter((path) => path !== AGENT_MEMORY_VIRTUAL_PATH && path !== USER_RULES_VIRTUAL_PATH);
    if (physicalPaths.length === 0) return;

    const response = await client.requestRead<{ notebooks?: Array<{ id?: string; name?: string }> }>('/api/notebook/lsNotebooks');
    const notebooks = response?.notebooks ?? [];
    const pathState: Record<string, unknown> = {};
    for (const path of physicalPaths) {
        const parts = path.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
        const notebookName = parts.shift() ?? '';
        const notebook = notebooks.find((item) => item.name === notebookName);
        if (!notebook?.id) {
            pathState[path] = { missing: true, notebookName };
            continue;
        }
        const hpath = `/${parts.join('/')}`;
        let ids: string[] = [];
        try {
            const resolved = await client.requestRead<unknown>('/api/filetree/getIDsByHPath', {
                path: hpath,
                notebook: notebook.id,
            });
            if (Array.isArray(resolved)) {
                ids = resolved.filter((value): value is string => typeof value === 'string');
            }
        } catch (error) {
            if (isDocumentAddressingError(error)) throw error;
            // 继续使用下方 SQL 兼容路径。
        }
        if (ids.length === 0) {
            const roots = await client.requestRead<Array<Record<string, unknown>>>('/api/query/sql', {
                stmt: `SELECT * FROM blocks WHERE box = ${sqlString(notebook.id)} AND hpath = ${sqlString(hpath)} ORDER BY id LIMIT 1`,
            });
            ids = Array.isArray(roots)
                ? roots.flatMap((row) => typeof row?.id === 'string' ? [row.id] : [])
                : [];
        }
        const rootID = ids[0];
        if (!rootID) {
            pathState[path] = { notebookID: notebook.id, hpath, missing: true };
            continue;
        }
        // blocks SQL 表异步建索引；若据此计算哈希，block.append 后的即时写入
        // 可能复用陈旧哈希。这里改读实时块树与各块当前 kramdown，
        // 使预检观察到与实际写入处理器一致的编辑器状态。
        const blocks = await listDocumentBlocksInTreeOrder(client, rootID);
        const markdown = await readDocumentEditableMarkdown(client, rootID, blocks);
        pathState[path] = {
            notebookID: notebook.id,
            hpath,
            rootID,
            blocks,
            markdown,
        };
    }
    state.fsPaths = pathState;
}

async function appendBlockRows(
    client: SiYuanClient,
    args: Record<string, unknown>,
    state: Record<string, unknown>,
): Promise<void> {
    const ids = collectTargetSelectors(args).filter((value) => /^\d{14}-[a-z0-9]{7}$/.test(value));
    const paths = collectPathSelectors(args);
    const tag = typeof args.label === 'string'
        ? args.label
        : typeof args.oldLabel === 'string'
            ? args.oldLabel
            : undefined;
    const clauses: string[] = [];
    if (ids.length > 0) {
        const liveBlocks: Record<string, unknown> = {};
        for (const id of ids) {
            let exists: boolean | undefined;
            try {
                const value = await client.requestRead<unknown>('/api/block/checkBlockExist', { id });
                if (typeof value === 'boolean') exists = value;
            } catch {
                exists = undefined;
            }
            if (exists === false) {
                liveBlocks[id] = { missing: true };
                continue;
            }
            if (exists === true) {
                const [info, attrs, kramdown, children] = await Promise.all([
                    client.requestRead('/api/block/getBlockInfo', { id }),
                    client.requestRead('/api/attr/getBlockAttrs', { id }),
                    client.requestRead('/api/block/getBlockKramdown', { id }),
                    client.requestRead('/api/block/getChildBlocks', { id }),
                ]);
                liveBlocks[id] = normalizeLiveBlockState({ info, attrs, kramdown, children });
                continue;
            }
            const values = ids.map(sqlString).join(',');
            clauses.push(`id IN (${values})`, `root_id IN (${values})`, `parent_id IN (${values})`);
            break;
        }
        state.liveBlocks = liveBlocks;
    }
    for (const path of paths) {
        clauses.push(`path = ${sqlString(path)}`, `hpath = ${sqlString(path)}`);
    }
    if (tag) clauses.push(`markdown LIKE ${sqlString(`%#${tag.replace(/^#|#$/g, '')}#%`)}`);
    if (clauses.length === 0) {
        state.blocks = [];
        return;
    }
    state.blocks = await client.requestRead<unknown[]>('/api/query/sql', {
        stmt: `SELECT * FROM blocks WHERE ${clauses.join(' OR ')} ORDER BY id`,
    });
}

function normalizeLiveBlockState(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(normalizeLiveBlockState);
    if (typeof value === 'string') return canonicalizeKramdownIal(value);
    if (!value || typeof value !== 'object') return value;

    const normalized: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        // 这些时间戳属于派生记录，不属于文档语义。
        // 思源对同一内容的多次读取还可能产生不同 IAL 属性顺序，
        // 因此计算哈希前必须同时规范化这两类差异。
        if (key === 'updated' || key === 'created') continue;
        normalized[key] = normalizeLiveBlockState(nested);
    }
    return normalized;
}

function canonicalizeKramdownIal(value: string): string {
    return value.replace(/\{:\s*([^}]*)\}/g, (_match, body: string) => {
        const attributes: Array<{ key: string; token: string }> = [];
        const tokenPattern = /([^\s=]+)=("(?:\\.|[^"])*"|[^\s]+)/g;
        let token: RegExpExecArray | null;
        while ((token = tokenPattern.exec(body)) !== null) {
            if (token[1] === 'updated' || token[1] === 'created') continue;
            attributes.push({ key: token[1], token: `${token[1]}=${token[2]}` });
        }
        attributes.sort((left, right) => left.key.localeCompare(right.key));
        return attributes.length > 0 ? `{: ${attributes.map((item) => item.token).join(' ')}}` : '{:}';
    });
}

async function verifyPostWriteSemanticState(
    client: SiYuanClient,
    permMgr: PermissionManager,
    category: ToolCategory,
    action: string,
    args: Record<string, unknown>,
): Promise<void> {
    if ((category === 'fs' || category === 'document') && action === 'reorder') {
        const { state } = await probeDocumentReorderState(client, permMgr, category, args);
        const currentIDs = Array.isArray(state.children)
            ? state.children
                .filter((child): child is Record<string, unknown> => isRecord(child))
                .map((child) => child.id)
                .filter((id): id is string => typeof id === 'string')
            : [];
        const requestedIDs = Array.isArray(state.requestedIDs)
            ? state.requestedIDs.filter((id): id is string => typeof id === 'string')
            : [];
        if (state.effectiveSortMode !== 6 || currentIDs.length !== requestedIDs.length || currentIDs.some((id, index) => id !== requestedIDs[index])) {
            throw safetyError('readback_mismatch', 'The document tree did not retain the requested complete order in custom sorting mode.');
        }
        return;
    }
    if (category === 'search' && action === 'criteria_save') {
        const name = typeof args.name === 'string' ? args.name : '';
        const { name: _ignoredName, ...expected } = isRecord(args.obj) ? args.obj : {};
        const criterion = (await searchApi.getCriteria(client)).find((item) => item.name === name);
        if (!criterion || !isDeepSubset(expected, criterion.obj)) {
            throw safetyError('readback_mismatch', `Saved-search criterion "${name}" did not retain the requested condition object.`);
        }
        return;
    }
    if (category === 'search' && action === 'criteria_remove') {
        const name = typeof args.name === 'string' ? args.name : '';
        const criterion = (await searchApi.getCriteria(client)).find((item) => item.name === name);
        if (criterion) {
            throw safetyError('readback_mismatch', `Saved-search criterion "${name}" is still present after removal.`);
        }
        return;
    }
    if (category !== 'search' || action !== 'find_replace') return;
    const method = typeof args.method === 'number' ? args.method : undefined;
    const methodName = typeof args.methodName === 'string' ? args.methodName : undefined;
    const isPlainKeyword = (method === undefined || method === 0)
        && (methodName === undefined || methodName === 'keyword')
        && args.paths === undefined
        && args.types === undefined
        && args.replaceTypes === undefined;
    if (!isPlainKeyword) return;

    const ids = Array.isArray(args.ids)
        ? args.ids.filter((value): value is string => typeof value === 'string')
        : [];
    const keyword = typeof args.k === 'string' ? args.k : '';
    const replacement = typeof args.r === 'string' ? args.r : '';
    if (ids.length === 0 || !keyword) return;

    const readbacks = await Promise.all(ids.map((id) => client.requestRead<unknown>('/api/block/getBlockKramdown', { id })));
    const markdown = readbacks.map((value) => {
        if (isRecord(value) && typeof value.kramdown === 'string') return value.kramdown;
        return typeof value === 'string' ? value : '';
    }).join('\n');
    if (!replacement.includes(keyword) && markdown.includes(keyword)) {
        throw safetyError('readback_mismatch', 'The find/replace response returned, but the original keyword is still present in the requested targets.');
    }
    if (replacement && replacement !== keyword && !markdown.includes(replacement)) {
        throw safetyError('readback_mismatch', 'The find/replace response returned, but the replacement text was not observed in the requested targets.');
    }
}

function isDeepSubset(expected: unknown, actual: unknown): boolean {
    if (Array.isArray(expected)) {
        return Array.isArray(actual)
            && expected.length === actual.length
            && expected.every((item, index) => isDeepSubset(item, actual[index]));
    }
    if (isRecord(expected)) {
        if (!isRecord(actual)) return false;
        return Object.entries(expected).every(([key, value]) => isDeepSubset(value, actual[key]));
    }
    return Object.is(expected, actual);
}

function enforceNotebookPermission(
    permMgr: PermissionManager,
    state: Record<string, unknown>,
    targetIds: string[],
    destructive: boolean,
): void {
    const boxes = new Set<string>();
    collectNotebookBoxes(state, boxes);
    for (const value of targetIds) {
        if (/^\d{14}-[a-z0-9]{7}$/.test(value) && permMgr.getAll()[value]) boxes.add(value);
    }
    for (const box of boxes) {
        const allowed = destructive ? permMgr.canDelete(box) : permMgr.canWrite(box);
        if (!allowed) throw safetyError('permission_denied', `Notebook ${box} does not allow this write.`);
    }
}

function collectNotebookBoxes(value: unknown, boxes: Set<string>): void {
    if (Array.isArray(value)) {
        for (const item of value) collectNotebookBoxes(item, boxes);
        return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        if ((key === 'box' || key === 'notebookID') && typeof nested === 'string' && nested.trim()) boxes.add(nested.trim());
        else collectNotebookBoxes(nested, boxes);
    }
}

function collectTargetSelectors(args: Record<string, unknown>): string[] {
    const values = new Set<string>();
    if (Array.isArray(args.items)) {
        for (const item of args.items) {
            if (isRecord(item) && typeof item.id === 'string' && item.id.trim()) values.add(item.id.trim());
        }
    }
    for (const [key, value] of Object.entries(args)) {
        if (!/(?:^id$|^ids$|ID$|IDs$|^documentIds?$|^projectId$|^notebook$|^path$|^from$|^to$|^oldPath$|^tag$|^label$|^oldLabel$)/.test(key)) continue;
        if (typeof value === 'string' && value.trim()) values.add(value.trim());
        if (Array.isArray(value)) {
            for (const item of value) if (typeof item === 'string' && item.trim()) values.add(item.trim());
        }
    }
    return [...values].sort();
}

function collectPathSelectors(args: Record<string, unknown>): string[] {
    const paths = new Set<string>();
    for (const key of ['path', 'from', 'to', 'oldPath', 'hpath']) {
        const value = args[key];
        if (typeof value === 'string' && value.trim()) paths.add(value.trim());
    }
    return [...paths].sort();
}

function collectStateSelectors(args: Record<string, unknown>): Record<string, unknown> {
    const selectors: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
        if (key === 'action' || key === 'requestId' || key === 'validateOnly' || key.startsWith('expected')) continue;
        if (/(?:^id$|ID$|IDs$|path|notebook|tag|label|row|column|key)/i.test(key)) selectors[key] = value;
    }
    return selectors;
}

function sqlString(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}

function hashResultField(precondition: string): string {
    if (precondition === 'structure') return 'structureHash';
    if (precondition === 'value') return 'valueHash';
    if (precondition === 'manifest') return 'manifestHash';
    if (precondition === 'source') return 'sourceHash';
    return 'stateHash';
}

function replayLedgerEntry(entry: WriteLedgerEntry): ToolResult {
    if (entry.state === 'committed') {
        return jsonResult({
            ...(entry.result ?? {}),
            requestId: entry.requestId,
            replayed: true,
            writeAttempted: false,
            writeExecuted: false,
        });
    }
    const recovery = entry.result?.autoCheckpoint ? { autoCheckpoint: entry.result.autoCheckpoint } : {};
    if (entry.state === 'failed_before_execute' && typeof entry.result?.code === 'string') {
        return writeSafetyFailure(entry.result.code, '此请求在目标写入前已停止。需要重试时请重新预检。', {
            requestId: entry.requestId, revalidateRequired: true, ...recovery,
        });
    }
    const unknown = writeSafetyFailure('outcome_unknown', `requestId ${entry.requestId} is in ${entry.state} state. 该编号已登记；先回读目标，确需补写时重新预检并使用新签发的 requestId，禁止盲目重试。`, {
        requestId: entry.requestId,
        ledgerState: entry.state,
        ...recovery,
    });
    const observation = entry.result;
    return jsonResult({ ...parseResultObject(unknown), replayed: true,
        ...(observation?.writeExecuted === true && { writeExecuted: true }),
        ...Object.fromEntries(['ids', 'unconfirmedIds', 'bodyUnverifiedIds', 'appendAcknowledged']
            .filter(key => observation?.[key] !== undefined).map(key => [key, observation![key]])),
    }, true);
}

function addSafetyMetadata(result: ToolResult, safety: Record<string, unknown>): ToolResult {
    const parsed = parseResultObject(result);
    const payload = parsed ? { ...parsed, safety } : { safety };
    return {
        ...result,
        content: [{ type: 'text', text: stringifyToolJson(payload) }],
        structuredContent: payload,
    };
}

function parseResultObject(result: ToolResult): Record<string, unknown> | null {
    if (result.structuredContent) return result.structuredContent;
    const text = result.content.find((item) => item.type === 'text')?.text;
    if (!text) return null;
    try {
        const parsed = JSON.parse(text);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : null;
    } catch {
        return null;
    }
}

function readHandlerErrorType(result: ToolResult): string {
    const payload = parseResultObject(result);
    return payload && isRecord(payload.error) && typeof payload.error.type === 'string'
        ? payload.error.type
        : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function writeSafetyErrorType(code: string): string {
    if ([
        'precondition_required',
        'invalid_request_id',
        'request_id_expired',
        'preflight_lease_invalid',
        'ambiguous_hash_prefix',
    ].includes(code)) return 'validation_error';
    if (code === 'invalid_arguments') return 'invalid_arguments';
    if (code === 'permission_denied') return 'permission_denied';
    if (code === 'state_changed' || code === 'idempotency_conflict') return 'state_changed';
    if (code === 'readback_mismatch') return 'readback_mismatch';
    if (code === 'outcome_unknown') return 'outcome_unknown';
    return 'write_safety_error';
}

function writeSafetyFailure(code: string, message: string, details: Record<string, unknown> = {}): ToolResult {
    const { autoCheckpoint, ...errorDetails } = details;
    return jsonResult({
        success: false,
        writeSafetyMode: 'strict',
        writeAttempted: false,
        writeExecuted: code === 'outcome_unknown' || code === 'readback_mismatch' ? null : false,
        transactionState: code === 'outcome_unknown' || code === 'readback_mismatch' ? 'unknown' : 'rejected',
        ...(autoCheckpoint ? { autoCheckpoint } : {}),
        error: { type: writeSafetyErrorType(code), code, message, ...errorDetails },
    }, true);
}

function writeSafetyFailureAfterAttempt(
    code: 'outcome_unknown' | 'readback_mismatch',
    message: string,
    details: Record<string, unknown> = {},
): ToolResult {
    const { autoCheckpoint, ...errorDetails } = details;
    return jsonResult({
        success: false,
        writeSafetyMode: 'strict',
        writeAttempted: true,
        writeExecuted: null,
        transactionState: 'unknown',
        ...(autoCheckpoint ? { autoCheckpoint } : {}),
        error: { type: writeSafetyErrorType(code), code, message, hint: '此 requestId 已登记，不能用于修改后的请求。先回读目标确认实际结果；确需补写时重新预检，使用新签发的 requestId，禁止盲目重试。', ...errorDetails },
    }, true);
}

function expectsObservableChange(category: ToolCategory, action: string, result: ToolResult): boolean {
    const payload = parseResultObject(result);
    if (!payload) return false;
    if (payload.changed === false) return false;
    for (const key of ['changed', 'created', 'updated', 'removed', 'overwritten', 'replaced', 'added']) {
        const value = payload[key];
        if (value === true || (typeof value === 'number' && value > 0)) return true;
    }
    return category === 'search' && action === 'find_replace';
}

function fromSafetyError(error: unknown): ToolResult {
    const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
        ? String((error as { code: string }).code)
        : 'write_safety_failed';
    const details = isRecord(error) ? {
        ...(typeof error.detailCode === 'string' ? { detailCode: error.detailCode } : {}),
        ...(Array.isArray(error.diagnostics) ? { diagnostics: error.diagnostics } : {}),
        ...(Array.isArray(error.blockingDiagnostics) ? { blockingDiagnostics: error.blockingDiagnostics } : {}),
    } : {};
    return writeSafetyFailure(code, error instanceof Error ? error.message : String(error), details);
}

function jsonResult(payload: Record<string, unknown>, isError = false): ToolResult {
    return {
        content: [{ type: 'text', text: stringifyToolJson(payload) }],
        structuredContent: payload,
        ...(isError ? { isError: true } : {}),
    };
}
