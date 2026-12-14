import type { SiYuanClient } from '../../api/client';
import type { CategoryToolConfig, SearchAction } from '../../core/config';
import { SEARCH_ACTION_HINTS, SEARCH_GUIDANCE } from '../../core/help';
import type { PermissionManager } from '../../core/permissions';
import {
    SearchActionSchema,
    SearchCriteriaListSchema,
    SearchCriteriaRemoveSchema,
    SearchCriteriaSaveSchema,
    SearchFindReplaceSchema,
    SearchCheckAnchorSchema,
    SearchFulltextSchema,
    SearchGetBacklinksSchema,
    SearchListInvalidRefsSchema,
    SearchListAtomsSchema,
    SearchLintSchema,
    SearchKnowledgeSchema,
    SearchImpactSchema,
    SearchSemanticSchema,
    SearchQuerySqlSchema,
    SearchSqlSchemaSchema,
    SearchRefsSchema,
} from '../../core/types';
import { defineTool } from '../internal/define-tool';
import { createZodActionVariant, type ActionVariant, type ToolResult } from '../internal/shared';
import { SEARCH_ACTION_HANDLERS } from './handlers';

export {
    filterBacklinkResultByPermission,
    filterFullTextSearchResultByPermission,
    filterItemsByPermission,
    filterItemsByPermissionAndPath,
} from './permission-filter';

export const SEARCH_TOOL_NAME = 'search';

export const SEARCH_VARIANTS: ActionVariant<SearchAction>[] = [
    createZodActionVariant('fulltext', SearchFulltextSchema, '按思源全文索引查块。Markdown 原行匹配请用 fs.search。'),
    createZodActionVariant('semantic', SearchSemanticSchema, 'Run low-level semantic discovery through the SiYuan 3.8 embedding index.'),
    createZodActionVariant('knowledge', SearchKnowledgeSchema, '检索知识：受控名称直达，支持混合召回、相邻上下文、可选TypeSafe文本精排及 prior_art 已核验成果预检。'),
    createZodActionVariant('impact', SearchImpactSchema, '反查直接和间接依赖、普通提及与更正确认，提供可读研究网络及导航。'),
    createZodActionVariant('list_atoms', SearchListAtomsSchema, '按项目、文档、类型、工作线及核验状态分页读取知识原子清单。'),
    createZodActionVariant('check_anchor', SearchCheckAnchorSchema, '检查可读知识域中的名称、别名冲突或同一项目的先例锚点变体。'),
    createZodActionVariant('lint', SearchLintSchema, '审计指定文档集合或笔记本的断链、名称冲突、孤儿、陈旧来源、大小及重复原子。'),
    createZodActionVariant('query_sql', SearchQuerySqlSchema, 'Execute a read-only SQL query against the database.'),
    createZodActionVariant('sql_schema', SearchSqlSchemaSchema, '读取当前思源内核的 SQL 表结构与字段说明。'),
    createZodActionVariant('get_backlinks', SearchGetBacklinksSchema, 'Find documents/blocks that link to or mention the given block.'),
    createZodActionVariant('search_refs', SearchRefsSchema, 'Search blocks that reference a given block or document.'),
    createZodActionVariant('find_replace', SearchFindReplaceSchema, 'Find and replace text in documents or blocks.'),
    createZodActionVariant('list_invalid_refs', SearchListInvalidRefsSchema, 'List invalid block references.'),
    createZodActionVariant('criteria_list', SearchCriteriaListSchema, 'List workspace saved-search criteria (name + opaque kernel condition object).'),
    createZodActionVariant('criteria_save', SearchCriteriaSaveSchema, 'Save or overwrite a named search criterion. Follow the strict write preflight.'),
    createZodActionVariant('criteria_remove', SearchCriteriaRemoveSchema, 'Remove a saved search criterion by name. Follow the strict write preflight.'),
];

const searchTool = defineTool<SearchAction>({
    name: SEARCH_TOOL_NAME,
    description: '🔍 Grouped search and query operations.',
    variants: SEARCH_VARIANTS,
    actionSchema: SearchActionSchema,
    aggregateOptions: {
        guidance: SEARCH_GUIDANCE,
        actionHints: SEARCH_ACTION_HINTS,
        guidanceInlineLimit: 5,
    },
    handlers: SEARCH_ACTION_HANDLERS,
});

export function listSearchTools(config: CategoryToolConfig<SearchAction>) {
    return searchTool.listTools(config);
}

export async function callSearchTool(
    client: SiYuanClient,
    args: Record<string, unknown> | undefined,
    config: CategoryToolConfig<SearchAction>,
    permMgr: PermissionManager,
): Promise<ToolResult> {
    return searchTool.callTool(client, args, config, permMgr);
}
