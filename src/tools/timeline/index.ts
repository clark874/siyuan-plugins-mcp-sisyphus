import { TIMELINE_JOURNAL, type TimelineJournal } from '../../core/write-safety-ledger';
import type { TimelineAction } from '../../core/config';
import { checkBlockExist } from '../../api/block';
import { isAutoCheckpointLabel, isAutoCheckpointTag } from '../../core/auto-checkpoint';
import { TIMELINE_ACTION_HINTS, TIMELINE_GUIDANCE } from '../../core/help';
import { workflowRecommendation } from '../../core/playbooks';
import {
    TimelineActionSchema,
    TimelineCompareNodeSchema,
    TimelineCompareRecentSchema,
    TimelineCreateNodeSchema,
    TimelineListNodesSchema,
} from '../../core/types';
import {
    compareTimelineNode,
    createDocumentTimelineNodes,
    createTimelineNode,
    listTimelineNodes,
} from '../../shared/timeline-service';
import { compareRecentDocumentHistory } from '../../shared/recent-history-service';
import { ensurePermissionForDocumentId, resolveDocumentContextById } from '../internal/context';
import { defineTool, type ToolHandlerContext } from '../internal/define-tool';
import { createJsonResult, createPermissionDeniedResult, createZodActionVariant, type ActionVariant } from '../internal/shared';
import { applyUiRefresh } from '../internal/ui-refresh';

export const TIMELINE_TOOL_NAME = 'timeline';

export const TIMELINE_VARIANTS: ActionVariant<TimelineAction>[] = [
    createZodActionVariant('list_nodes', TimelineListNodesSchema, '列出时间线节点。按文档默认读取本篇索引，补查未登记的标签时使用 reconcileTags=true。'),
    createZodActionVariant('create_node', TimelineCreateNodeSchema, '创建命名恢复点。可让多篇文档共用一个快照，并分别返回时间线标签。'),
    createZodActionVariant('compare_node', TimelineCompareNodeSchema, 'Compare one document with a timeline node.'),
    createZodActionVariant('compare_recent', TimelineCompareRecentSchema, 'Compare one document with its newest different native history checkpoint.'),
];

export async function prepareTimelineCreate({ client, permMgr, rawArgs }: ToolHandlerContext) {
    const parsed = TimelineCreateNodeSchema.parse(rawArgs);
    if (isAutoCheckpointLabel(parsed.name)) {
        throw Object.assign(new Error('该名称前缀保留给严格写入自动创建的恢复点。'), { code: 'invalid_arguments' });
    }
    if (parsed.scope === 'global') return { parsed, documentIds: [], denied: null };
    const documentIds = parsed.documentIds ?? [parsed.documentId!];
    const contexts = await Promise.all(documentIds.map(id => resolveDocumentContextById(client, id)));
    await permMgr.reload();
    for (const [index, { documentId, notebook }] of contexts.entries()) {
        if (!permMgr.canWrite(notebook)) {
            return { parsed, documentIds, denied: createPermissionDeniedResult(notebook, permMgr.get(notebook), 'write') };
        }
        if (documentId !== documentIds[index]) {
            throw Object.assign(new Error('恢复点需要文档根块 ID。'), { code: 'invalid_arguments' });
        }
    }
    return { parsed, documentIds, denied: null };
}

const timelineTool = defineTool<TimelineAction>({
    name: TIMELINE_TOOL_NAME,
    description: '🕓 Grouped document timeline and snapshot comparison operations.',
    variants: TIMELINE_VARIANTS,
    actionSchema: TimelineActionSchema,
    aggregateOptions: {
        guidance: TIMELINE_GUIDANCE,
        actionHints: TIMELINE_ACTION_HINTS,
    },
    handlers: {
        list_nodes: async ({ client, permMgr, rawArgs }) => {
            const parsed = TimelineListNodesSchema.parse(rawArgs);
            const scope = parsed.scope ?? (parsed.documentId ? 'document' : 'global');
            if (scope !== 'global') {
                const { denied } = await ensurePermissionForDocumentId(client, permMgr, parsed.documentId!, 'read');
                if (denied) return denied;
            }
            return createJsonResult(await listTimelineNodes(client, { ...parsed, scope }));
        },
        create_node: async ({ client, permMgr, rawArgs }) => {
            const { parsed, documentIds, denied } = await prepareTimelineCreate({ client, permMgr, rawArgs });
            if (denied) return denied;
            if (parsed.scope === 'document') {
                const journal = (rawArgs as { [TIMELINE_JOURNAL]?: TimelineJournal })[TIMELINE_JOURNAL];
                if (parsed.documentIds) {
                    return createJsonResult(await createDocumentTimelineNodes(client, parsed.name, documentIds, journal));
                }
                const [documentId] = documentIds;
                const result = await createTimelineNode(client, parsed, journal);
                return applyUiRefresh(
                    client,
                    createJsonResult({
                        ...result,
                        ...(!result.partialFailure && result.node?.tag ? {
                            recommendedPlaybook: workflowRecommendation('safe-doc-refactor'),
                            nextCall: {
                                tool: 'timeline',
                                action: 'compare_node',
                                args: { documentId, tag: result.node.tag },
                                purpose: '文档修改完成后核验变更。',
                            },
                        } : {}),
                    }),
                    [{ type: 'reloadProtyle', id: documentId }],
                );
            }
            return createJsonResult(await createTimelineNode(client, parsed));
        },
        compare_node: async ({ client, permMgr, rawArgs }) => {
            const parsed = TimelineCompareNodeSchema.parse(rawArgs);
            const deletedDocument = isAutoCheckpointTag(parsed.tag)
                && /^\d{14}-[a-z0-9]{7}$/u.test(parsed.documentId)
                && await checkBlockExist(client, parsed.documentId) === false;
            if (deletedDocument) {
                await permMgr.reload();
            } else {
                const { context, denied } = await ensurePermissionForDocumentId(client, permMgr, parsed.documentId, 'read');
                if (denied) return denied;
                if (context.documentId !== parsed.documentId) {
                    throw Object.assign(new Error('compare_node 需要文档根块 ID。'), { code: 'invalid_arguments' });
                }
            }
            return createJsonResult(await compareTimelineNode(client, {
                ...parsed, deletedDocument, canReadHistoricalNotebook: (id) => permMgr.canRead(id),
            }));
        },
        compare_recent: async ({ client, permMgr, rawArgs }) => {
            const parsed = TimelineCompareRecentSchema.parse(rawArgs);
            const { denied } = await ensurePermissionForDocumentId(client, permMgr, parsed.documentId, 'read');
            if (denied) return denied;
            return createJsonResult(await compareRecentDocumentHistory(client, parsed));
        },
    },
});

export const listTimelineTools = timelineTool.listTools;
export const callTimelineTool = timelineTool.callTool;
