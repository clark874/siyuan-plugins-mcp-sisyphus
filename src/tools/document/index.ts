import type { SiYuanClient } from '../../api/client';
import type { DocumentAction, CategoryToolConfig } from '../../core/config';
import { DOCUMENT_ACTION_HINTS, DOCUMENT_GUIDANCE } from '../../core/help';
import type { PermissionManager } from '../../core/permissions';
import {
    DocumentActionSchema,
    DocumentCreateSchema,
    DocumentDuplicateSchema,
    DocumentExportMarkdownSchema,
    DocumentGetChildBlocksSchema,
    DocumentGetChildDocsSchema,
    DocumentGetDocSchema,
    DocumentGetOutlineSchema,
    DocumentGetInsertionPointsSchema,
    DocumentListTreeSchema,
    DocumentLookupSchema,
    DocumentMoveSchema,
    DocumentReorderSchema,
    DocumentRenameSchema,
    DocumentSearchDocsSchema,
    DocumentSetAttrSchema,
} from '../../core/types';
import { defineTool } from '../internal/define-tool';
import { createZodActionVariant, type ActionVariant, type ToolResult } from '../internal/shared';
import { DOCUMENT_ACTION_HANDLERS } from './handlers';

export const DOCUMENT_TOOL_NAME = 'document';

export const DOCUMENT_VARIANTS: ActionVariant<DocumentAction>[] = [
    createZodActionVariant('create', DocumentCreateSchema, '创建文档；思源 3.8.9 优先 parentID + title，null 表示根位置，标题可含 /；普通 path 与 parentPath 保持兼容。'),
    createZodActionVariant('lookup', DocumentLookupSchema, 'Look up document IDs, storage paths, human-readable paths, and document metadata from one document reference.'),
    createZodActionVariant('rename', DocumentRenameSchema, 'Rename a document'),
    createZodActionVariant('move', DocumentMoveSchema, 'Move a document to another location'),
    createZodActionVariant('reorder', DocumentReorderSchema, 'Apply a complete manual order to visible direct child documents and enable custom sorting.'),
    createZodActionVariant('get_child_blocks', DocumentGetChildBlocksSchema, 'Get top-level blocks of a document'),
    createZodActionVariant('get_child_docs', DocumentGetChildDocsSchema, 'Get child documents'),
    createZodActionVariant('set_attr', DocumentSetAttrSchema, 'Set document metadata such as icon and cover image.'),
    createZodActionVariant('list_tree', DocumentListTreeSchema, 'Get document tree'),
    createZodActionVariant('search_docs', DocumentSearchDocsSchema, 'Search documents by title'),
    createZodActionVariant('get_doc', DocumentGetDocSchema, 'Read document Markdown in complete block windows, or return the current HTML view.'),
    createZodActionVariant('get_outline', DocumentGetOutlineSchema, 'Get the native SiYuan heading tree for a document without reading its body.'),
    createZodActionVariant('get_insertion_points', DocumentGetInsertionPointsSchema, '列出根文档每个二级标题的末尾插入锚点和直属块数，不返回正文。'),
    createZodActionVariant('duplicate', DocumentDuplicateSchema, '用思源原生方式在同一笔记本复制普通文档，返回新文档 ID。'),
    createZodActionVariant('export_markdown', DocumentExportMarkdownSchema, '按思源原生规则导出 Markdown 文本。日常正文读取使用 get_doc。'),
];

const documentTool = defineTool<DocumentAction>({
    name: 'document',
    description: '📝 Grouped document operations.',
    variants: DOCUMENT_VARIANTS,
    actionSchema: DocumentActionSchema,
    aggregateOptions: {
        guidance: DOCUMENT_GUIDANCE,
        actionHints: DOCUMENT_ACTION_HINTS,
        propertyDescriptionOverrides: {
            path: 'Path value. For action="create", use a human-readable target path such as /Inbox/Weekly Note. For action="lookup" and path-based rename/remove/move, use a storage path returned by document(action="lookup", id=..., include=["path"]); use hpath for human-readable lookup.',
            parentPath: '思源 3.8.9 优先使用 parentID 与独立 title；带斜杠的标题不可拼接为路径。Parent path for title-based creation. Accepts a human-readable parent path such as /Inbox or a storage path ending in .sy returned by document(action="lookup").',
            fromPaths: 'Source storage paths returned by document(action="lookup").',
            toPath: 'Target storage path. Use the storage path of an existing destination document returned by document(action="lookup").',
        },
    },
    handlers: DOCUMENT_ACTION_HANDLERS,
});

export function listDocumentTools(config: CategoryToolConfig<DocumentAction>) {
    return documentTool.listTools(config);
}

export async function callDocumentTool(
    client: SiYuanClient,
    args: Record<string, unknown> | undefined,
    config: CategoryToolConfig<DocumentAction>,
    permMgr: PermissionManager,
): Promise<ToolResult> {
    return documentTool.callTool(client, args, config, permMgr);
}
