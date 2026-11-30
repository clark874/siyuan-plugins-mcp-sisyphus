import type { SiYuanClient } from '../../api/client';
import type { CategoryToolConfig, FsAction } from '../../core/config';
import { FS_ACTION_HINTS, FS_GUIDANCE } from '../../core/help';
import type { PermissionManager } from '../../core/permissions';
import {
    FsActionSchema,
    FsLsSchema,
    FsMvSchema,
    FsReorderSchema,
    FsReplaceSchema,
    FsReadSchema,
    FsRmSchema,
    FsSearchSchema,
    FsTreeSchema,
    FsWriteSchema,
    FsWriteAtomsSchema,
    FsLinkKnowledgeSchema,
} from '../../core/types';
import { defineTool } from '../internal/define-tool';
import { createZodActionVariant, type ActionVariant, type ToolResult } from '../internal/shared';
import { FS_ACTION_HANDLERS } from './handlers';

export const FS_TOOL_NAME = 'fs';

export const FS_VARIANTS: ActionVariant<FsAction>[] = [
    createZodActionVariant('ls', FsLsSchema, 'List direct child documents using human-readable paths.'),
    createZodActionVariant('tree', FsTreeSchema, 'List a recursive document tree using human-readable paths.'),
    createZodActionVariant('read', FsReadSchema, 'Read complete display-block Markdown windows by human-readable path, with outline and continuation metadata.'),
    createZodActionVariant('write', FsWriteSchema, 'Create a document, stripping a duplicate leading title heading when present; overwrite=true performs a full body replacement.'),
    createZodActionVariant('write_atoms', FsWriteAtomsSchema, '向既有文档一次提交多条知识原子及其属性；先预检，同一批次可按稳定块 ID 续接。'),
    createZodActionVariant('link_knowledge', FsLinkKnowledgeSchema, '在既有文档一次提交一条或一批知识关系，验证每条的端点、方向、权限和真实引用。'),
    createZodActionVariant('replace', FsReplaceSchema, 'Apply exact old/new text replacement edits inside matched non-complex Markdown block DOM without rebuilding the document.'),
    createZodActionVariant('rm', FsRmSchema, 'Delete a document by human-readable path.'),
    createZodActionVariant('mv', FsMvSchema, 'Move or rename a document by human-readable paths.'),
    createZodActionVariant('reorder', FsReorderSchema, 'Apply a complete manual order to visible direct child documents and enable custom sorting.'),
    createZodActionVariant('search', FsSearchSchema, '按真实路径搜索原始块 Markdown 行；返回 blockId 和块内行号，不调用导出管线。'),
];

const fsTool = defineTool<FsAction>({
    name: 'fs',
    description: '📂 Simplified filesystem-style document operations.',
    variants: FS_VARIANTS,
    actionSchema: FsActionSchema,
    aggregateOptions: {
        guidance: FS_GUIDANCE,
        actionHints: FS_ACTION_HINTS,
    },
    handlers: FS_ACTION_HANDLERS,
});

export function listFsTools(config: CategoryToolConfig<FsAction>) {
    return fsTool.listTools(config);
}

export async function callFsTool(
    client: SiYuanClient,
    args: Record<string, unknown> | undefined,
    config: CategoryToolConfig<FsAction>,
    permMgr: PermissionManager,
): Promise<ToolResult> {
    return fsTool.callTool(client, args, config, permMgr);
}
