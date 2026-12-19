import {
    ACTIONS_BY_CATEGORY,
    type AvAction,
    type BlockAction,
    type DocumentAction,
    type FileAction,
    type FsAction,
    type NotebookAction,
    type LiteratureAction,
    type ProjectAction,
    type ProvenanceAction,
    type SearchAction,
    type SystemAction,
    type TagAction,
    type TimelineAction,
    type ToolCategory,
} from './config';
import { CHANGELOG_RESOURCE_URI } from './changelog';
import { ATOM_WRITE_ATTRIBUTES, formatKnowledgeRelationHelp } from './knowledge-write-contract';

export const FS_GUIDANCE = [
    'Use human-readable workspace paths such as /Notebook/Folder/Doc.',
    'Prefer fs for ordinary Markdown reads and writes; use block or av for native structures.',
    'Read before replacing or overwriting, and use the strict write preflight contract.',
];
export const NOTEBOOK_GUIDANCE = [
    'Use notebook IDs for configuration, permission, and root-child reads.',
    'Closed or initializing notebooks may require opening in SiYuan before child documents are available.',
];
export const DOCUMENT_GUIDANCE = [
    'Use lookup to resolve stable IDs and storage paths before advanced document operations.',
    'For create, path is notebook-local; do not include the notebook name or a leading duplicate title heading.',
    'Use get_doc windows or get_outline instead of requesting an unbounded document body.',
];
export const BLOCK_GUIDANCE = [
    'Read the target block before update, replace, move, or attribute changes.',
    'Use append, prepend, or insert for multi-block Markdown; use update for one block.',
    'Strict writes require validateOnly preflight followed by the issued request ID and matching state credential.',
];
export const AV_GUIDANCE = [
    '自动化与模板扩展要求思源 3.8.8；先读取完整规则，预览后再执行严格写入，来源与派生目标都须有相应权限。',
    'Discover the AV schema before changing rows, columns, or cells.',
    'Use returned rowID and columnID values; do not infer database identifiers.',
    'After a mutation, reread the affected AV state.',
];
export const FILE_GUIDANCE = [
    'File actions are limited to registered text-only project sources.',
    'Register the exact local project root and specify coreFiles. First registration scans by default. The server rejects broad system roots, credential paths and SiYuan workspace data.',
    'Binary, image, OCR, archive, template, asset, import, and export workflows are outside this MCP surface.',
];
export const PROJECT_GUIDANCE = [
    'Use project.snapshot as the bounded machine-readable project recovery view.',
    'Provide exactly one of cwd, projectId, or projectName.',
];
export const SEARCH_GUIDANCE = [
    'Use knowledge for governed retrieval, fulltext for lexical search, semantic for embedding candidates, and query_sql for bounded read-only SQL.',
    'find_replace is the mutating exception and must follow strict write preflight.',
    'Asset filename, OCR, and asset-content search are intentionally excluded.',
];
export const LITERATURE_GUIDANCE = [
    '用 find_evidence 发现或查询思源文献库，直接返回可打开的原文块。已知 DOI 或题名可精确定位。',
    'Use status first when Zotero availability or upstream tool drift is uncertain.',
    'Use get_citations for paper-wide incoming SiYuan links and locate_quote for exact Zotero Markdown evidence.',
    'The gateway exposes fixed read-only paper, collection, full-text, and annotation operations.',
    'Local attachment paths, Zotero mutations, and semantic-index management remain outside this surface.',
];
export const TAG_GUIDANCE = [
    'List tags before rename or remove, then reread the global tag state after mutation.',
];
export const TIMELINE_GUIDANCE = [
    'Timeline supports listing nodes, creating nodes, and read-only comparisons.',
    'Deletion and rollback actions are intentionally excluded from the MCP surface.',
];
export const SYSTEM_GUIDANCE = [
    'Use bootstrap for connection, permissions, capability, path, and skill-entry discovery.',
    'Use audit_environment for a compact masked environment check and changelog for upgrade impact.',
];
export const EXTENSION_GUIDANCE = [
    'Only the approved native read-only allowlist and approved plugin tools are exposed.',
    'Use extension(action="list", refresh=true) to refresh official MCP discovery.',
];
export const PROVENANCE_GUIDANCE = [
    'Pass the calling Agent session explicitly; shared servers cannot infer concurrent client identity.',
    'Use occurredAt for chronology and stable block references for atom evidence.',
];

export const FS_ACTION_HINTS: Partial<Record<FsAction, string>> = {
    write_atoms: `一个原子对应一个正文段落。续接保留 batchId 和条目身份；全部提供不同的 itemKey 时可重排，全部省略时保留原清单及次序。默认全部通过后一次追加；bestEffort 跳过预检失败项，身份冲突时停止。预检返回 plannedIds、existingIds、failed 和 identityBasis。attrs 允许 ${ATOM_WRITE_ATTRIBUTES.join('、')}。新原子可同次提供 custom-source-path（绝对路径）、custom-verification-evidence、项目 ID 与 custom-verification-context（同项目已登记会话或事件块），直接写为 execution-verified。跨仓复算可传 externalArtifactDigests，需 numeric 轴、可读的外部登记清单和实算一致的 SHA-256。写入 evidence-verified 须有项目 ID、核验依据、custom-derivation-mode、分号连接的 custom-verification-axes 和 artifactDigests。逐字证据使用 sourceExcerpt。提取公式时保留定义及来源行号；数学断言的二次转述须有 symbolic 轴。溯源属性由 provenance.record_event 自动写入。核验依据须由操作者沿来源回读。若回执含 bodyUnverifiedIds，这些块已确认落盘并保留计划属性；按 ID 核读正文，勿重发新增。`,
    link_knowledge: `需要可写的既有目标文档与可读原子。单条提供 fromId、toId、kind 和 evidence；多条改用 links 数组，均通过预检后一次追加。每条说明关系方向与适用边界，提交后回读真实端点引用。允许组合：${formatKnowledgeRelationHelp()}。`,
    search: '别名 search_markdown。按路径搜索原始 Markdown，不触发导出；matchScope 默认 line，block 可在块内跨行，document 仅用于单文档。查思源全文索引用 search.fulltext，按自然问题探索用 search.knowledge。',
    read: 'Returns complete display-block windows with outline and continuation metadata.',
    write: 'Creates a missing document; overwrite of existing content requires strict state validation.',
    replace: 'Use exact old/new text copied from fs.read.',
    rm: '提交严格预检凭据，服务端先建立恢复点。按原文档 ID 核对删除；若结果未知，先回读再决定是否续接。',
    mv: '提交严格预检凭据，服务端先建立恢复点。按原文档 ID 核对目的笔记本及路径；若结果未知，先回读再决定是否续接。',
};
export const NOTEBOOK_ACTION_HINTS: Partial<Record<NotebookAction, string>> = {
    get_permissions: 'Omit notebook or pass notebook="all" for every visible notebook.',
    get_child_docs: 'Returns direct root children for one notebook ID.',
};
export const DOCUMENT_ACTION_HINTS: Partial<Record<DocumentAction, string>> = {
    get_insertion_points: '按二级标题查新增段落的位置。使用返回的 previousID 调用 block.insert；空章节的 previousID 为标题自身。',
    create: 'Use notebook plus a notebook-local path or parentPath plus title.',
    lookup: 'Resolve one ID, storage path, or human-readable path reference.',
    move: 'Use stable IDs or storage paths returned by lookup.',
    reorder: 'Provide the complete intended direct-child order.',
    get_doc: 'Read complete block windows and continue with nextWindow.',
    get_outline: '读取原生标题树。只需要前几项时设置 limit，按大纲顺序计算全部层级的标题，保留返回部分的树结构。headingCount 是总数，omittedHeadingCount 是省略数量。',
};
export const BLOCK_ACTION_HINTS: Partial<Record<BlockAction, string>> = {
    insert: 'Provide nextID, previousID, or parentID.',
    append: '追加到文档或容器子块。标题没有子块，请用 block.insert 与 previousID 插入同级块。',
    update: 'Replace one block while preserving governed attributes.',
    replace: '从 get_kramdown 复制精确旧文。保留内联代码时，old 和 new 使用对应的反引号片段。列表容器会定位唯一匹配的子段落，预检返回实际段落 ID；多处匹配时改用具体段落 ID。',
    patch_table: '局部更新普通表格单元格或追加数据行。行列号从 1 开始，表头不计入行号。按列匹配时须在原表命中唯一行；预检可核对匹配后的行列号。',
    move: 'Provide stable block IDs and a destination selector.',
    batch_kramdown: 'Reads up to 20 blocks while preserving order and per-item errors.',
    set_attrs: '提交 id、attrs 或同一批 items。首次证据晋级或清除陈旧核验时使用 verification 提交结构化凭据，服务端回读当前正文并实算产物摘要。陈旧标记与核验指纹由服务端维护。',
};
export const AV_ACTION_HINTS: Partial<Record<AvAction, string>> = {
    get_automations: '读取所有镜像共享的完整规则配置。',
    set_automations: '整体保存规则，新增、修改、停用与移除均先读取原配置并严格预检；不会删除已有条目。',
    preview_collection: '分页预览已保存且启用的块规则；只读，不会创建条目。',
    collect_blocks: '提交预览后选定的来源块；来源块及目标数据库均需写权限，执行时内核重新匹配。',
    preview_template: '用实际源条目求值模板，只返回目标字段值；不保存、不触发规则。',
    render: '先用 ignoreRows=true 发现结构；temporarySort={column,order} 只影响本次渲染，不修改共享排序。',
    add_rows: 'Reuse returned rowID values for subsequent cell writes.',
    set_cells: 'Each cell needs the exact rowID, columnID, and matching value type.',
    duplicate: 'Matches SiYuan copy-as-mirror behavior: call the kernel duplicate API, spin the AV block DOM, then commit an insert transaction. previousID overrides the insertion target; otherwise MCP uses blockID or the resolved owning database block.',
};
export const FILE_ACTION_HINTS: Partial<Record<FileAction, string>> = {
    register_project_source: '登记真实项目根目录，默认随登记扫描首次清单，使用严格预检。系统根、凭证路径和思源工作区数据会被拒绝。',
    scan_project_manifest: '预检回显宿主与当前 Git 修订；无法证实接续既有清单时停止，请核对工作树。',
    resolve_project_source: '核对内置路径限制、清单和笔记本权限后解析路径。优先受控读取正文。',
    read_project_source: 'Read bounded redacted UTF-8 text from a manifest-listed path.',
    list_project_sources: 'Lists identities and binding status without exposing roots by default.',
};
export const PROJECT_ACTION_HINTS: Partial<Record<ProjectAction, string>> = {
    audit_integrity: '按 projectId 交叉核查资料身份、知识目录、原子、关系、入口及投影。未覆盖项见 unverified。默认查登记的核心文件，可传 sourcePaths 指定清单相对路径。includeLocalDelta=true 只读核对本机差量，reuseReadiness 统计复用信息登记情况。',
    paper_manifest: '传 projectId，paperKey 与 paperKeys 二选一。proof 追踪证明与限制，auditWorkstream 诊断指定工作线，sourceIds 对照来源，auditAV 指定 avID、blockID、column。检查 coverage 与 partial。',
    compile_milestone: '已有知识页传 path、milestone、projectId、atoms。新资料设 sourceKey，原子用 sourceRef=$资料键 和 sourceRange。核对回执 delta。relations 端点可用 $条目键。可另设 relationsPath，使用 atomView 和 viewCells 绑定文本列。严格预检后提交，相同参数及请求号续接。恢复点未确认停止。',
    snapshot: '状态、事件头和绑定回读用 compact；接续用 working_set，workstreams 限定准确工作线；full 提供有界原文。',
    sync_mindmap: '原生导图要求思源 3.8.6；display 要求 3.8.8。失败查看 blockingDiagnostics；仅在显式列出 allowStaleWorkstreams 时带标记同步指定滞后工作线。',
    record_review: '按工作线提交 Agent 核查记录，basis 与 revision 来自 paper_manifest 的 audit.queue.tasks。非完成项须有 next。',
    advance_projection: '按严格预检推进权威状态块。旧段落仅推进游标时传 cursorOnly=true。versions 只写状态块。跨线引用用 sourceWorkstream，cursorAction=unchanged_cross_workstream 表示目标本线游标和时间保持原值。',
    archive_progress: '按月预检并归档明确日期且已满 30 天的条目；原块 ID、正文及热区引用保留。先核对预检的 movingBlockIds。',
};
export const SEARCH_ACTION_HINTS: Partial<Record<SearchAction, string>> = {
    fulltext: '别名 search_index。查思源全文索引。多词关键词首窗为空时尝试词元 OR，并说明实际词元覆盖。指定文档的 Markdown 原行匹配用 fs.search。',
    semantic: 'Returns candidates from the configured embedding index; verify source attributes before reuse.',
    knowledge: '自然语言探索用 hybrid，向量超时保留本地命中。立项前用 prior_art 与 projectId 核对已有成果、关联警告及裁决，回读原块和凭据，空结果不足以判定新颖性。复用查询选择 intent=reuse_opportunity，同项目可设 scope=same_project 和 excludeWorkstream，按 pagination.nextPage 翻页，历史块须核实项目与来源。',
    impact: '按 id 和 direction（upstream、downstream 或 both）追踪直接和间接依赖、普通提及与更正处理。knowledge 可按 intent 查询 reuse_opportunity、asset_links、relation_matrix。',
    list_atoms: '按 projectId、rootIds、atomTypes、workstream、verificationStatus 分页读取可读原子的元数据和短预览。查重和选择关系端点均可用。',
    check_anchor: '写入前用 candidates=["词元"] 和 candidateKind="name"|"alias" 检查命名碰撞。用 candidateKind="prior_art" 和 projectId 核对同项目的先例锚点变体，如 breusch1999:moment-redundancy。拆分后最多 50 项。',
    query_sql: '仅接受只读 SELECT，支持以 SELECT 结束的 WITH。请用 LIMIT、maxRows 或 maxBytes 限制输出。显式列清单原样返回；通配查询精简时会列出 omittedColumns。原子清单优先用 search.list_atoms，断链检查用 search.list_invalid_refs。',
    find_replace: 'Mutates content and requires strict preflight plus exact target scope.',
    criteria_save: 'Overwrites the named saved-search criterion after strict validation.',
    criteria_remove: 'Removes one named saved-search criterion after strict validation.',
};
export const LITERATURE_ACTION_HINTS: Partial<Record<LiteratureAction, string>> = {
    find_evidence: '查询已登记的思源文献 AV 并回读正文。向量和 Jev 须显式启用。未标记块默认参与取证，返回 unknown；标记指纹失配时也返回 unknown。有效的 abstract、references、metadata、caption 角色默认排除。查看 retrieval.roleScheme，filteredByContentRole 是本次排除的候选块数。',
    status: 'Checks live connectivity, formal tool discovery, advertised-contract drift, libraries, and semantic-index state.',
    list_collections: 'Defaults to the complete nested collection tree.',
    list_collection_items: 'Lists bounded items for one exact collection key.',
    search_papers: 'Searches bibliographic metadata and can add a bounded full-text condition.',
    get_paper: 'Combines bibliographic metadata with bounded content unless includeContent=false.',
    get_citations: 'Lists indexed references to the paper document and all its original-text blocks, with citing context.',
    locate_quote: 'Locates exact text in a Zotero Markdown attachment and returns source lines, heading, and SHA-256.',
    get_annotations: 'Provide exactly one of itemKey or query.',
};
export const TAG_ACTION_HINTS: Partial<Record<TagAction, string>> = {
    rename: 'Renames a workspace tag label everywhere it appears.',
    remove: 'Removes one global tag label after strict validation.',
};
export const TIMELINE_ACTION_HINTS: Partial<Record<TimelineAction, string>> = {
    list_nodes: '传 documentId 默认按文档列出已登记节点（coverage=document_index）。用 reconcileTags=true 补查仓库标签；全局及 all 范围扫描仓库标签。',
    create_node: '创建命名恢复点。用 documentIds 为多篇文档共享一次底层快照。若回执部分完成，先按标签或快照 ID 核对结果，勿重建整批。',
    compare_node: '只读比较指定标签中的文档和当前正文。需要内核支持按快照 ID 读取文件清单，涉及历史笔记本时检查读取权限。',
    compare_recent: 'Reads the newest different native document-history checkpoint.',
};
export const SYSTEM_ACTION_HINTS: Partial<Record<SystemAction, string>> = {
    changelog: 'Read one version or changes since a known previous plugin version.',
    bootstrap: '刷新实时权限。已知场景时用 brief=true，取版本、笔记本和写安全摘要；首次发现能力时用完整启动。',
    get_write_receipt: '超时后按原 requestId 查询最后确认阶段。未查到不代表未执行，禁止换号盲重试。',
    audit_environment: '报告脱敏配置键和扩展包数量。本机排障可显式传 includeWorkspacePath=true，路径不可用时返回 null。',
    validate_source_audit: 'Validates a frozen external source-audit handoff.',
};
export const PROVENANCE_ACTION_HINTS: Partial<Record<ProvenanceAction, string>> = {
    register_session: 'Idempotently registers or refreshes one Agent session.',
    record_event: 'Records one knowledgeization event with stable references.',
    list_project_sessions: 'Lists registered sessions for one project.',
    list_atom_events: 'Lists events that reference one atom.',
};
export const EXTENSION_ACTION_HINTS: Partial<Record<string, string>> = {
    list: 'Set refresh=true to reread the official SiYuan MCP registry.',
};

export const TOOL_GUIDANCE_BY_CATEGORY: Record<ToolCategory, string[]> = {
    fs: FS_GUIDANCE, notebook: NOTEBOOK_GUIDANCE, document: DOCUMENT_GUIDANCE,
    block: BLOCK_GUIDANCE, av: AV_GUIDANCE, file: FILE_GUIDANCE,
    project: PROJECT_GUIDANCE, search: SEARCH_GUIDANCE, literature: LITERATURE_GUIDANCE, provenance: PROVENANCE_GUIDANCE,
    tag: TAG_GUIDANCE, timeline: TIMELINE_GUIDANCE, system: SYSTEM_GUIDANCE,
    extension: EXTENSION_GUIDANCE,
};

export const TOOL_ACTION_HINTS: Record<ToolCategory, Partial<Record<string, string>>> = {
    fs: FS_ACTION_HINTS, notebook: NOTEBOOK_ACTION_HINTS, document: DOCUMENT_ACTION_HINTS,
    block: BLOCK_ACTION_HINTS, av: AV_ACTION_HINTS, file: FILE_ACTION_HINTS,
    project: PROJECT_ACTION_HINTS, search: SEARCH_ACTION_HINTS, literature: LITERATURE_ACTION_HINTS, provenance: PROVENANCE_ACTION_HINTS,
    tag: TAG_ACTION_HINTS, timeline: TIMELINE_ACTION_HINTS, system: SYSTEM_ACTION_HINTS,
    extension: EXTENSION_ACTION_HINTS,
};

export interface HelpExample {
    title: string;
    description?: string;
    mcp: Record<string, unknown>;
}

const EMPTY_EXAMPLES: Partial<Record<string, HelpExample[]>> = {};
export const TOOL_ACTION_EXAMPLES: Record<ToolCategory, Partial<Record<string, HelpExample[]>>> = {
    fs: { read: [{ title: 'Read a document', mcp: { action: 'read', path: '/Notebook/Document' } }] },
    notebook: EMPTY_EXAMPLES,
    document: EMPTY_EXAMPLES,
    block: EMPTY_EXAMPLES,
    av: EMPTY_EXAMPLES,
    file: EMPTY_EXAMPLES,
    project: { snapshot: [{ title: 'Recover project state', mcp: { action: 'snapshot', cwd: '/absolute/project/path' } }] },
    search: EMPTY_EXAMPLES,
    literature: { status: [{ title: 'Check Zotero source', mcp: { action: 'status' } }] },
    provenance: EMPTY_EXAMPLES,
    tag: EMPTY_EXAMPLES,
    timeline: EMPTY_EXAMPLES,
    system: { get_version: [{ title: 'Get SiYuan version', mcp: { action: 'get_version' } }] },
    extension: { list: [{ title: 'Refresh official tool discovery', mcp: { action: 'list', refresh: true } }] },
};

export { ACTIONS_BY_CATEGORY } from './config';
export const TOOL_OVERVIEW_RESOURCE_URI = 'siyuan://help/tool-overview';
export const DOCUMENT_PATH_RESOURCE_URI = 'siyuan://help/document-path-semantics';
export const EXAMPLES_RESOURCE_URI = 'siyuan://help/examples';
export const AI_LAYOUT_GUIDE_RESOURCE_URI = 'siyuan://help/ai-layout-guide';
export const WRITE_SAFETY_RESOURCE_URI = 'siyuan://help/write-safety';
export const USER_RULES_RESOURCE_URI = 'siyuan://help/user-rules';
export const ACTION_RESOURCE_TEMPLATE_URI = 'siyuan://help/action/{tool}/{action}';
export { CHANGELOG_RESOURCE_URI };

export function getActionHint(tool?: string, action?: string): string | undefined {
    if (!tool || !action || !isKnownToolCategory(tool)) return undefined;
    return TOOL_ACTION_HINTS[tool][action];
}

export function isKnownToolCategory(tool: string): tool is ToolCategory {
    return Object.prototype.hasOwnProperty.call(ACTIONS_BY_CATEGORY, tool);
}

export function isKnownAction(tool: ToolCategory, action: string): boolean {
    return (ACTIONS_BY_CATEGORY[tool] as readonly string[]).includes(action);
}
