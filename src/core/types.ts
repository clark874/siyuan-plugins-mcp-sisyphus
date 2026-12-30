import { z } from "zod";

import { AV_ACTIONS, BLOCK_ACTIONS, DOCUMENT_ACTIONS, FILE_ACTIONS, FS_ACTIONS, NOTEBOOK_ACTIONS, PROJECT_ACTIONS, PROVENANCE_ACTIONS, SEARCH_ACTIONS, SYSTEM_ACTIONS, TAG_ACTIONS, TIMELINE_ACTIONS } from "./config";
import type { NotebookConf } from "../types/shared";
import { PROJECT_SOURCE_ACCESSES, PROJECT_SOURCE_COVERAGES, PROJECT_SOURCE_KINDS, PROJECT_SOURCE_ROLES, PROJECT_SOURCE_STATUSES } from "./project-source-contract";
import { PROVENANCE_CAPTURE_METHODS, PROVENANCE_PROVIDERS } from "./provenance";
import { KNOWLEDGE_RELATION_KINDS } from "./knowledge-write-contract";
import { PLAYBOOK_IDS } from "./playbooks";

const NotebookConfSchema: z.ZodType<Partial<NotebookConf>> = z.object({
    name: z.string().optional(),
    closed: z.boolean().optional(),
    refCreateSavePath: z.string().optional(),
    createDocNameTemplate: z.string().optional(),
    dailyNoteSavePath: z.string().optional(),
    dailyNoteTemplatePath: z.string().optional(),
});

const DocumentReferenceSchema = z.object({
    id: z.string().optional(),
    notebook: z.string().optional(),
    path: z.string().optional(),
});

const DocumentPathReferenceSchema = DocumentReferenceSchema.superRefine((value, ctx) => {
    const hasId = typeof value.id === "string";
    const hasPathRef = typeof value.notebook === "string" || typeof value.path === "string";

    if (hasId === hasPathRef) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide either id or notebook + path.",
        });
        return;
    }

    if (hasPathRef && (!value.notebook || !value.path)) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Both notebook and path are required when id is not provided.",
        });
    }
});

const DocumentMoveReferenceSchema = z.object({
    fromPaths: z.array(z.string()).optional(),
    toNotebook: z.string().optional(),
    toPath: z.string().optional(),
    fromIDs: z.array(z.string()).optional(),
    toID: z.string().optional(),
}).superRefine((value, ctx) => {
    const hasPathMode = Array.isArray(value.fromPaths) || typeof value.toNotebook === "string" || typeof value.toPath === "string";
    const hasIdMode = Array.isArray(value.fromIDs) || typeof value.toID === "string";

    if (hasPathMode === hasIdMode) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide either fromPaths + toNotebook + toPath or fromIDs + toID.",
        });
        return;
    }

    if (hasPathMode && (!value.fromPaths || !value.toNotebook || !value.toPath)) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "fromPaths, toNotebook, and toPath are required for path-based moves.",
        });
    }

    if (hasIdMode && (!value.fromIDs || !value.toID)) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "fromIDs and toID are required for ID-based moves.",
        });
    }
});

export const FsActionSchema = z.enum(FS_ACTIONS);
export const NotebookActionSchema = z.enum(NOTEBOOK_ACTIONS);
export const DocumentActionSchema = z.enum(DOCUMENT_ACTIONS);
export const BlockActionSchema = z.enum(BLOCK_ACTIONS);
export const AvActionSchema = z.enum(AV_ACTIONS);
export const FileActionSchema = z.enum(FILE_ACTIONS);
export const ProjectActionSchema = z.enum(PROJECT_ACTIONS);
export const ProvenanceActionSchema = z.enum(PROVENANCE_ACTIONS);

const ProjectWorkstreamSchema = z.string().trim().min(1).max(128);
const ProjectWorkstreamsSchema = z.array(ProjectWorkstreamSchema).min(1).max(30).refine((names) => new Set(names).size === names.length, '工作线名称不能重复。');

export const ProjectSnapshotSchema = z.object({
    action: z.literal("snapshot"),
    cwd: z.string().min(1).optional().describe("Absolute current working directory supplied by the Agent host"),
    projectId: z.string().min(1).max(256).optional().describe("Exact registered project ID"),
    projectName: z.string().min(1).max(256).optional().describe("Exact normalized project display name"),
    productOffset: z.number().int().min(0).optional().describe('按 pagination.knowledgeProducts.nextOffset 续读资料及原子，使用 summary 视图。'),
    eventLimit: z.number().int().min(1).max(100).optional().describe("Recent event limit, default 10"),
    sessionLimit: z.number().int().min(1).max(100).optional().describe("Registered session limit, default 20"),
    validateSessions: z.boolean().optional().describe("Validate local session records, default true"),
    includeRelations: z.boolean().optional().describe('按需从快照中已收录的可读原子展开一跳关系。'),
    workstreams: ProjectWorkstreamsSchema.optional().describe('按工作线精确筛选状态与事件；省略则返回所有工作线。'),
    view: z.enum(['summary', 'full', 'working_set', 'compact']).optional().describe('默认 summary；full 附有界原文；working_set 聚焦接续；compact 只读当前状态、事件头、绑定与投影诊断。'),
}).superRefine((value, ctx) => {
    const selectors = [value.cwd, value.projectId, value.projectName].filter((item) => typeof item === "string");
    if (selectors.length !== 1) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Provide exactly one of cwd, projectId, or projectName." });
    }
    if (value.view === 'compact' && value.includeRelations) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['includeRelations'], message: '关系探查请用 summary 或 full。' });
    }
});

export const ProvenanceSessionIdentitySchema = z.object({
    provider: z.enum(PROVENANCE_PROVIDERS),
    sessionId: z.string().min(1).max(256),
    hostAlias: z.string().min(1).max(64).optional(),
    captureMethod: z.enum(PROVENANCE_CAPTURE_METHODS),
});

const ProjectMindmapNodeStyleSchema = z.object({
    width: z.number().min(0).max(4096).optional(),
    branchColor: z.number().int().min(0).max(63).optional(),
    textColor: z.string().max(128).optional(),
    backgroundColor: z.string().max(128).optional(),
    borderColor: z.string().max(128).optional(),
    lineColor: z.string().max(128).optional(),
    fontSize: z.number().min(0).max(256).optional(),
    borderWidth: z.number().min(0).max(32).optional(),
    borderRadius: z.number().min(0).max(256).optional(),
    lineWidth: z.number().min(0).max(32).optional(),
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    lineDash: z.boolean().optional(),
    shape: z.enum(['underline', 'rectangle', 'capsule']).optional().describe('思源 3.8.11 节点形状'),
    connectorStyle: z.enum(['spline', 'orthogonal', 'bezier', 'rounded']).optional().describe('思源 3.8.11 节点入线样式'),
}).strict();
const ProjectMindmapKeySchema = z.string().min(1).max(256);
export const ProjectMindmapDisplaySchema = z.object({
    rootTitle: z.string().max(256).optional().describe('导图根标题；不改动项目名'),
    connectorStyle: z.enum(['spline', 'orthogonal', 'bezier', 'rounded']).optional().describe('树形连线样式'),
    viewLocked: z.boolean().optional().describe('是否锁定导图视图'),
    appearance: z.object({
        version: z.literal(1),
        palette: z.array(z.string().regex(/^#[0-9a-f]{6}$/i)).max(24),
        rootColor: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
        nodeStyle: z.enum(["layered", "branch"]).optional(),
        backgroundColor: z.union([z.literal(''), z.string().regex(/^#[0-9a-f]{6}$/i)]).optional(),
    }).strict().optional().describe("思源 3.8.9 原生全局主题；省略保留现有主题"),
    nodes: z.record(ProjectMindmapKeySchema, ProjectMindmapNodeStyleSchema).refine((value) => Object.keys(value).length <= 160, '最多配置 160 个节点').optional().describe('按快照稳定节点键指定样式；仅覆盖提供的样式字段'),
    relations: z.array(z.object({
        id: z.string().min(1).max(128).optional().describe('稳定关系标识；省略时复用相同端点的标识或生成稳定标识'),
        fromKey: ProjectMindmapKeySchema.describe('关系起点的稳定节点键，$root 代表根'),
        toKey: ProjectMindmapKeySchema.describe('关系终点的稳定节点键，$root 代表根'),
        label: z.string().max(256).optional(),
        color: z.string().max(128).optional(),
        width: z.number().min(0).max(32).optional(),
        dash: z.boolean().optional(),
        arrowDirection: z.enum(['forward', 'reverse', 'both', 'none']).optional(),
        pathStyle: z.enum(['auto', 'straight', 'bezier', 'rounded']).optional().describe('思源 3.8.11 自由关系路径'),
        strokeStyle: z.enum(['solid', 'dashed', 'long-dashed', 'dotted']).optional().describe('思源 3.8.11 自由关系线型'),
    }).strict()).max(160).optional().describe('显式传入时替换关系集合；空数组清空，省略则保留'),
    summaries: z.array(z.object({
        id: z.string().min(1).max(128).optional().describe('稳定概要标识；省略时按相同范围复用或生成'),
        parentKey: ProjectMindmapKeySchema.describe('共同父节点的稳定键；$root 代表顶级范围'),
        nodeKeys: z.array(ProjectMindmapKeySchema).min(1).max(160).describe('同父、连续且按导图顺序排列的节点键；概要范围可嵌套但不能交叉'),
        label: z.string().max(256).optional(),
        color: z.string().max(128).optional(),
    }).strict()).max(160).optional().describe('显式传入时替换概要集合；空数组清空，省略则保留；使用原生第 2 版元数据'),
}).strict().describe('思源 3.8.8／3.8.9 导图显示配置；未指定字段保留原值，不修改管理正文或结构');
export type ProjectMindmapDisplay = z.infer<typeof ProjectMindmapDisplaySchema>;

export const ProjectSyncMindmapSchema = z.object({
    action: z.literal('sync_mindmap'),
    projectId: z.string().min(1).max(256).describe('已登记项目的精确标识'),
    autoSync: z.boolean().optional().describe('生成后自动同步；默认 true，false 停止后续自动同步'),
    rebindIfMissing: z.boolean().optional().describe('仅在严格预检确认已登记根块被删除、原进度页仍属于项目且没有其他原生导图时重建绑定。'),
    display: ProjectMindmapDisplaySchema.optional(),
    allowStaleWorkstreams: ProjectWorkstreamsSchema.optional().describe('只允许列出的滞后工作线参与导图同步，并在其分支明确标记投影滞后。'),
});

const ProjectProjectionFieldSchema = z.string().trim().min(1).max(3000).regex(/^[^\r\n]+$/, '按字段传单行 Markdown；保留其他列表项。');
export const PROJECT_PROGRESS_VERSION_PATTERN = /^v?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/u;
const ProjectProgressVersionSchema = z.string().trim().max(128).regex(PROJECT_PROGRESS_VERSION_PATTERN, '请传已核实的版本号。').optional();
export const ProjectAdvanceProjectionSchema = z.object({
    action: z.literal('advance_projection'),
    projectId: z.string().trim().min(1).max(256),
    workstream: ProjectWorkstreamSchema.describe('准确工作线名称；project 表示当前项目状态。'),
    sourceWorkstream: ProjectWorkstreamSchema.optional().describe('明确引用本项目另一工作线的最新事件；仍只修改目标工作线，并保留其本线游标。项目状态仍须使用全项目头部。'),
    eventId: z.string().trim().min(1).max(128).describe('已登记事件的稳定业务标识或思源块 ID。'),
    occurredAt: z.string().datetime({ offset: true }).describe('与已登记事件一致的事实时间。'),
    cursorOnly: z.boolean().optional().describe('仅更新状态块的事件游标，不改正文或版本；兼容旧段落式状态。'),
    phase: ProjectProjectionFieldSchema.optional().describe('更新当前阶段。'),
    progress: ProjectProjectionFieldSchema.optional().describe('更新当前进度；没有进度项时使用当前焦点项。'),
    recentDone: ProjectProjectionFieldSchema.optional().describe('更新最近完成项的首段；有日期的历史子项保留。'),
    nextStep: ProjectProjectionFieldSchema.optional().describe('更新唯一下一步。'),
    blockers: ProjectProjectionFieldSchema.optional().describe('更新当前阻塞；无阻塞时可填写「无」。'),
    rejected: ProjectProjectionFieldSchema.optional().describe('更新已否决方案的首段；保留其下既有条目。'),
    artifacts: ProjectProjectionFieldSchema.optional().describe('更新关键产物入口；用户可见的本地路径使用核实的绝对路径。'),
    versions: z.object({
        code: ProjectProgressVersionSchema,
        published: ProjectProgressVersionSchema,
        installed: ProjectProgressVersionSchema,
        runtime: ProjectProgressVersionSchema,
    }).strict().optional().describe('仅更新状态块权威版本；按维度传入已核实的代码、发布、磁盘安装与运行版本。'),
}).superRefine((value, ctx) => {
    if (!value.cursorOnly) return;
    for (const field of ['phase', 'progress', 'recentDone', 'nextStep', 'blockers', 'rejected', 'artifacts', 'versions'] as const) {
        if (value[field] !== undefined) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: 'cursorOnly 不接受正文字段或版本声明。' });
        }
    }
});

export const ProjectArchiveProgressSchema = z.object({
    action: z.literal('archive_progress'),
    projectId: z.string().trim().min(1).max(256),
    month: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/).describe('要归档的事实月份（YYYY-MM）；只迁移已满 30 天的显式日期条目。'),
    workstream: ProjectWorkstreamSchema.optional().describe('可选的准确工作线名称；省略则处理项目页中可确认的归档项。'),
});

const ProvenanceProjectBaseSchema = z.object({
    projectBlockId: z.string().min(1),
    projectId: z.string().min(1).max(256),
});

export const ProvenanceRegisterSessionSchema = ProvenanceProjectBaseSchema.extend({
    action: z.literal("register_session"),
    session: ProvenanceSessionIdentitySchema,
    occurredAt: z.string().datetime().optional(),
});

export const ProvenanceRecordEventSchema = ProvenanceProjectBaseSchema.extend({
    action: z.literal("record_event"),
    eventId: z.string().min(1).max(128),
    operation: z.string().min(1).max(256),
    workstream: z.string().trim().min(1).max(128),
    occurredAt: z.string().datetime().optional(),
    sourceSession: ProvenanceSessionIdentitySchema,
    compileSession: ProvenanceSessionIdentitySchema.optional(),
    targetAtomIds: z.array(z.string().min(1)).min(1).max(500),
    automationId: z.string().min(1).max(256).optional(),
});

export const ProvenanceListProjectSessionsSchema = z.object({
    action: z.literal("list_project_sessions"),
    projectId: z.string().min(1).max(256),
    limit: z.number().int().min(1).max(500).optional(),
    validate: z.boolean().optional(),
});

export const ProvenanceListAtomEventsSchema = z.object({
    action: z.literal("list_atom_events"),
    atomId: z.string().min(1),
    limit: z.number().int().min(1).max(500).optional(),
});

export const ProvenanceResolveSessionLinkSchema = z.object({
    action: z.literal("resolve_session_link"),
    provider: z.enum(PROVENANCE_PROVIDERS),
    sessionId: z.string().min(1).max(256),
    hostAlias: z.string().min(1).max(64).optional(),
});

export const ProvenanceValidateSessionSchema = ProvenanceResolveSessionLinkSchema.extend({
    action: z.literal("validate_session"),
});

export const ProvenanceDiscoverSessionSchema = z.object({
    action: z.literal("discover_session"),
    provider: z.enum(PROVENANCE_PROVIDERS),
    limit: z.number().int().min(1).max(50).optional(),
    activeWindowSeconds: z.number().int().min(1).max(3600).optional(),
});
export const TimelineActionSchema = z.enum(TIMELINE_ACTIONS);

export const FsLsSchema = z.object({
    action: z.literal("ls"),
    path: z.string().describe("Human-readable workspace path, such as /Notebook/Folder or / for notebook roots"),
});

export const FsTreeSchema = z.object({
    action: z.literal("tree"),
    path: z.string().describe("Human-readable workspace path, such as /Notebook/Folder or / for all readable notebooks"),
    maxDepth: z.number().int().min(0).max(20).optional().describe("Max tree depth to return (default 3)"),
});

export const FsReadSchema = z.object({
    action: z.literal("read"),
    path: z.string().describe("Human-readable document path"),
    blockStart: z.number().int().min(0).optional().describe("Zero-based display-block index to start reading from (default 0)"),
    blockLimit: z.number().int().min(1).max(200).optional().describe("Maximum complete display blocks to return (default 50)"),
    tokenBudget: z.number().int().min(1).max(32000).optional().describe("Approximate token budget for the window (default 2000). A single oversized block is still returned whole."),
    includeBlockIds: z.boolean().optional().describe("Include a sidecar blockRefs mapping without adding block IDs to Markdown content (default false)"),
}).passthrough().superRefine((value, ctx) => {
    for (const key of ["page", "pageSize"] as const) {
        if (value[key] !== undefined) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: [key],
                message: `${key} character pagination was removed; use blockStart, blockLimit, and tokenBudget.`,
            });
        }
    }
});

const ReferenceModeSchema = z.enum(['preserve', 'dynamic', 'static']).optional()
    .describe('Markdown 引用默认保持单引号动态、双引号固定，裸引用补动态锚。显式转换只作用于写入的新文本。');

export const FsWriteSchema = z.object({
    referenceMode: ReferenceModeSchema,
    action: z.literal("write"),
    path: z.string().describe("Human-readable document path"),
    markdown: z.string().describe("Markdown content to create or write. Do not include a leading # Title; a matching create-time H1 is stripped automatically."),
    overwrite: z.boolean().optional().describe("When true, replace an existing document body while keeping the document node and title. This is a full body replacement."),
});

const KnowledgeArtifactDigestsSchema = z.array(z.object({
    relativePath: z.string().trim().min(1).max(255).describe('当前主机已登记项目清单中的相对路径'),
    sha256: z.string().regex(/^(?:sha256:)?[0-9a-f]{64}$/iu).describe('本次核验的产物 SHA-256'),
}).strict()).min(1).max(5).optional();

const KnowledgeVerificationProofSchema = z.object({
    artifactDigests: KnowledgeArtifactDigestsSchema.describe('仅 evidence-verified 使用，服务端按主项目清单核验产物。'),
    externalArtifactDigests: z.array(z.object({
        absolutePath: z.string().trim().min(1).max(4096),
        sha256: z.string().regex(/^(?:sha256:)?[0-9a-f]{64}$/iu),
        commandSummary: z.string().trim().min(1).max(512),
        exitCode: z.literal(0),
    }).strict()).min(1).max(5).optional().describe('仅 execution-verified 使用，引用其他已登记项目中的产物。命令及退出状态由提交方登记。'),
    sourceExcerpt: z.object({
        relativePath: z.string().trim().min(1).max(255),
        startLine: z.number().int().min(1).max(1_000_000),
        endLine: z.number().int().min(1).max(1_000_000),
        sha256: z.string().regex(/^(?:sha256:)?[0-9a-f]{64}$/iu).describe('原文指定行以 LF 连接、无额外尾部换行的 SHA-256。'),
    }).strict().optional().describe('主项目原文精确锚点，须同时列入 artifactDigests。'),
    overrideReason: z.string().trim().min(1).max(512).optional().describe('主张优先权软告警的豁免依据。'),
}).strict();
export type KnowledgeVerificationProof = z.infer<typeof KnowledgeVerificationProofSchema>;

export const FsWriteAtomsSchema = z.object({
    referenceMode: ReferenceModeSchema,
    action: z.literal('write_atoms'),
    path: z.string().min(1).describe('已存在的目标文档路径'),
    batchId: z.string().min(1).max(128).describe('本批稳定标识，重试时使用同一批次。'),
    atoms: z.array(KnowledgeVerificationProofSchema.extend({
        itemKey: z.string().trim().min(1).max(128).optional().describe('条目的固定键。同批要么全填要么全省略；全填时可以重排重试，省略时维持原始次序。'),
        markdown: z.string().trim().min(1).max(16000).describe('一个 Markdown 正文段落'),
        attrs: z.record(z.string(), z.string().max(4096)),
    }).strict()).min(1).max(50),
    mode: z.enum(['atomic', 'bestEffort']).optional().describe('默认 atomic。bestEffort 跳过预检拒绝的项，其余一次提交'),
});

const KnowledgeLinkSchema = z.object({
    fromId: z.string().regex(/^\d{14}-[a-z0-9]{7}$/),
    toId: z.string().regex(/^\d{14}-[a-z0-9]{7}$/),
    kind: z.enum(KNOWLEDGE_RELATION_KINDS),
    evidence: z.string().trim().min(1).max(16000).describe('实际证据或适用边界，单段 Markdown，端点引用由系统补齐'),
}).strict();

export const FsLinkKnowledgeSchema = KnowledgeLinkSchema.partial().extend({
    action: z.literal('link_knowledge'),
    path: z.string().min(1).describe('关系块所在的既有文档路径'),
    links: z.array(KnowledgeLinkSchema).min(1).max(80).optional().describe('同一文档的一批关系，与单条关系的 fromId、toId、kind、evidence 互斥。'),
}).strip().superRefine((value, ctx) => {
    const singleFields = [value.fromId, value.toId, value.kind, value.evidence];
    if (value.links ? singleFields.some(field => field !== undefined) : singleFields.some(field => field === undefined)) {
        ctx.addIssue({ code: 'custom', path: ['links'], message: '请提供 links，或者完整提供单条 fromId、toId、kind、evidence。' });
    }
});

export const FsReplaceEditSchema = z.object({
    old: z.string().min(1).describe("Original text to match exactly. Supports multi-line strings."),
    new: z.string().describe("Replacement text. Supports multi-line strings."),
    replace_all: z.boolean().optional().describe("When true, replace every exact match. Defaults to false."),
}).strict();

export const FsReplaceSchema = z.object({
    referenceMode: ReferenceModeSchema,
    action: z.literal("replace"),
    path: z.string().describe("Human-readable document path to modify"),
    edit: z.union([
        FsReplaceEditSchema,
        z.array(FsReplaceEditSchema).min(1),
    ]).describe("One replacement edit or an array of edits to apply sequentially inside editable non-complex Markdown blocks without rebuilding the document"),
});

export const FsRmSchema = z.object({
    action: z.literal("rm"),
    path: z.string().describe("Human-readable document path to delete"),
});

export const FsMvSchema = z.object({
    action: z.literal("mv"),
    from: z.string().describe("Human-readable source document path"),
    to: z.string().describe("Human-readable destination document path"),
});

export const FsReorderSchema = z.object({
    action: z.literal("reorder"),
    path: z.string().describe("Human-readable notebook or parent document path"),
    orderedPaths: z.array(z.string()).min(1).describe("Complete ordered list of all visible direct child document paths"),
});

export const FsSearchSchema = z.object({
    action: z.literal("search"),
    path: z.string().describe("Human-readable document or folder path to search within"),
    matchScope: z.enum(['line', 'block', 'document']).optional().describe('匹配单位，默认 line；block 支持块内跨行，document 仅支持明确单文档并映射跨块命中。跨行正则请使用 [\\s\\S] 等明确表达。'),
    query: z.string().describe("原始块 Markdown 中的文本或 JavaScript 正则表达式"),
    regex: z.boolean().optional().describe("Treat query as a JavaScript regular expression"),
    caseSensitive: z.boolean().optional().describe("Use case-sensitive matching"),
    page: z.number().int().min(1).optional().describe("Page number (1-based), default 1"),
    pageSize: z.number().int().min(1).max(200).optional().describe("Matches per page, default 50"),
});

export const NotebookListSchema = z.object({
    action: z.literal("list"),
});

export const NotebookGetConfSchema = z.object({
    action: z.literal("get_conf"),
    notebook: z.string().describe("Notebook ID"),
});

export const NotebookGetPermissionsSchema = z.object({
    action: z.literal("get_permissions"),
    notebook: z.string().optional().describe('Notebook ID, or "all" to return every notebook permission entry. Omit to return all notebooks.'),
});

export const NotebookGetChildDocsSchema = z.object({
    action: z.literal("get_child_docs"),
    notebook: z.string().describe("Notebook ID"),
    page: z.number().int().positive().optional().describe("Page number (1-based), default 1"),
    pageSize: z.number().int().positive().optional().describe("Rows per page, default 50"),
});

export const DocumentCreateSchema = z.object({
    referenceMode: ReferenceModeSchema,
    action: z.literal("create"),
    notebook: z.string().describe("Notebook ID"),
    path: z.string().optional().describe("Human-readable target path, must start with / (e.g., /foo/bar). Parent paths must already exist."),
    parentPath: z.string().optional().describe("父文档的可读路径或 .sy 存储路径"),
    parentID: z.string().nullable().optional().describe("思源 3.8.9：父文档 ID；null 明确表示笔记本根位置，与 title 配合"),
    expectedParentRevision: z.string().min(1).optional().describe("可选父路径版本，来自 lookup 的 identity.revision；变化时拒绝创建"),
    title: z.string().optional().describe("Document title when creating under parentPath"),
    markdown: z.string().optional().describe("Markdown content, defaults to empty. Do not include a leading # Title; a matching H1 is stripped automatically."),
    sorts: z.array(z.string()).optional().describe("Compatibility option retained for older callers; title-based creation now uses the reliable path flow"),
    icon: z.string().optional().describe("Optional document icon. Prefer a Unicode hex code string such as '1f4d4' for 📔 instead of a raw emoji character."),
}).superRefine((value, ctx) => {
    const hasPath = typeof value.path === "string";
    const hasTitleMode = value.parentID !== undefined || typeof value.parentPath === "string" || typeof value.title === "string";

    if (hasPath && hasTitleMode) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide either path, or parentPath + title, not both.",
            path: ["path"],
        });
        return;
    }

    if (value.parentID !== undefined && value.parentPath !== undefined || value.expectedParentRevision && value.parentID === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "parentID 与 parentPath 只能选一个；父版本必须配合 parentID。", path: ["parentID"] });
    }
    if (!hasPath && ((!value.parentPath && value.parentID === undefined) || typeof value.title !== "string")) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide path, or provide both parentPath and title.",
            path: ["path"],
        });
    }
});

const DocumentResolveIncludeSchema = z.enum(["id", "ids", "path", "hpath", "docInfo", "identity"]);

export const DocumentLookupSchema = z.object({
    action: z.literal("lookup"),
    id: z.string().optional().describe("Document ID to look up"),
    notebook: z.string().optional().describe("Notebook ID, required with path or hpath"),
    path: z.string().optional().describe("Storage path to look up when notebook is provided, e.g. /20240318112233-abc123.sy. Human-readable paths should use hpath instead."),
    hpath: z.string().optional().describe("Human-readable path to look up when notebook is provided"),
    hPath: z.string().optional().describe("Alias for hpath"),
    segments: z.array(z.string().max(512)).min(1).max(128).optional().describe("思源 3.8.9：逐级标题段；单段 A/B 保留为一个标题，不拆分斜杠"),
    parentID: z.string().optional().describe("标题段解析的起始父文档 ID；省略则从笔记本根开始"),
    include: z.array(DocumentResolveIncludeSchema).optional().describe('Fields to include: "id", "ids", "path", "hpath", "docInfo"'),
}).superRefine((value, ctx) => {
    const hpath = value.hpath ?? value.hPath;
    const sourceCount = [value.id, value.path, hpath].filter((field) => typeof field === "string").length + (value.segments ? 1 : 0);
    if (value.parentID && !value.segments) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "parentID 必须配合 segments。", path: ["parentID"] });
    if (sourceCount !== 1) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide exactly one source: id, notebook + path, or notebook + hpath.",
            path: ["id"],
        });
    }
    if (!value.id && !value.notebook) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "notebook is required when resolving path or hpath.",
            path: ["notebook"],
        });
    }
});

export const DocumentDuplicateSchema = z.object({
    action: z.literal('duplicate'),
    id: z.string().regex(/^\d{14}-[a-z0-9]{7}$/).describe('原文档 ID。原生复制在同一笔记本生成副本。'),
});

export const DocumentExportMarkdownSchema = z.object({
    action: z.literal('export_markdown'),
    refMode: z.number().int().min(2).max(4).optional().describe('块引用：2 思源块链接，3 仅锚文本，4 文内锚链接及外部脚注。省略沿用思源设置。'),
    embedMode: z.number().int().min(0).max(1).optional().describe('嵌入块：0 原内容，1 引用格式。省略沿用思源设置。'),
    yfm: z.boolean().optional().describe('是否包含 YAML 文档头，默认开启。'),
    id: z.string().regex(/^\d{14}-[a-z0-9]{7}$/).describe('要按思源原生导出规则读取的文档 ID。'),
});

export const DocumentRenameSchema = z.object({
    action: z.literal("rename"),
    title: z.string().describe("New document title"),
}).and(DocumentPathReferenceSchema);

export const DocumentMoveSchema = z.object({
    action: z.literal("move"),
    sourceProjectId: z.string().trim().min(1).optional().describe('跨项目迁移时指定原项目和目标项目，只传一个源文档 ID。'),
    targetProjectId: z.string().trim().min(1).optional().describe('目标项目 ID，toID 必须为其已登记的中枢。'),
    registerMissingSources: z.boolean().optional().describe('明确允许将缺少归属的文档登记为目标项目资料。'),
}).and(DocumentMoveReferenceSchema);

export const DocumentReorderSchema = z.object({
    action: z.literal("reorder"),
    parentID: z.string().describe("Notebook ID or parent document ID"),
    orderedIDs: z.array(z.string()).min(1).describe("Complete ordered list of all visible direct child document IDs"),
});

export const DocumentGetChildBlocksSchema = z.object({
    action: z.literal("get_child_blocks"),
    id: z.string().describe("Document ID"),
});

export const DocumentGetChildDocsSchema = z.object({
    action: z.literal("get_child_docs"),
    id: z.string().describe("Document ID"),
});

export const DocumentSetAttrSchema = z.object({
    action: z.literal("set_attr"),
    id: z.string().describe("Document ID"),
    attrs: z.object({
        icon: z.string().optional().describe("Icon value. Prefer a Unicode hex code string such as '1f4d4'."),
        cover: z.union([z.string(), z.null()]).optional().describe("Cover source. Use null or empty string to clear the cover."),
    }).describe("Document metadata attributes to set"),
}).superRefine((value, ctx) => {
    if (value.attrs.icon === undefined && value.attrs.cover === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Provide at least one of attrs.icon or attrs.cover.", path: ["attrs"] });
    }
});

export const DocumentListTreeSchema = z.object({
    action: z.literal("list_tree"),
    notebook: z.string().describe("Notebook ID"),
    path: z.string().describe("Storage path or / for the notebook root"),
    maxDepth: z.number().optional().describe("Max tree depth to return (default 3). Deeper nodes are collapsed to childCount."),
});

export const DocumentSearchDocsSchema = z.object({
    action: z.literal("search_docs"),
    notebook: z.string().describe("Notebook ID"),
    query: z.string().describe("Keyword to search in document titles"),
    path: z.string().optional().describe("Optional storage path to narrow the search scope after permission filtering"),
});

export const DocumentGetDocSchema = z.object({
    action: z.literal("get_doc"),
    id: z.string().describe("Document ID"),
    mode: z.enum(["markdown", "html"]).optional().describe('Return mode: "markdown" (default) or "html"'),
    size: z.number().optional().describe("Optional maximum content size hint"),
    blockStart: z.number().int().min(0).optional().describe("Zero-based display-block index to start reading from in markdown mode (default 0)"),
    blockLimit: z.number().int().min(1).max(200).optional().describe("Maximum complete display blocks to return in markdown mode (default 50)"),
    tokenBudget: z.number().int().min(1).max(32000).optional().describe("Approximate token budget for the markdown window (default 2000). A single oversized block is still returned whole."),
    includeBlockIds: z.boolean().optional().describe("Include a sidecar blockRefs mapping in markdown mode without adding block IDs to content (default false)"),
}).passthrough().superRefine((value, ctx) => {
    for (const key of ["page", "pageSize"] as const) {
        if (value[key] !== undefined) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: [key],
                message: `${key} character pagination was removed; use blockStart, blockLimit, and tokenBudget.`,
            });
        }
    }
    if (value.mode !== "html") return;
    for (const key of ["blockStart", "blockLimit", "tokenBudget", "includeBlockIds"] as const) {
        if (value[key] !== undefined) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: [key],
                message: `${key} is only supported when mode="markdown".`,
            });
        }
    }
});

export const DocumentGetOutlineSchema = z.object({
    action: z.literal("get_outline"),
    id: z.string().describe("Document ID"),
    preview: z.boolean().optional().describe("Use SiYuan preview-mode outline semantics (default false)"),
    limit: z.number().int().min(1).max(500).optional().describe('按大纲顺序最多返回多少个标题（含子标题）；省略返回完整大纲。'),
});

export const DocumentGetInsertionPointsSchema = z.object({
    action: z.literal('get_insertion_points'),
    id: z.string().trim().min(1).describe('中枢或普通文档的根文档 ID'),
});

export const BlockInsertSchema = z.object({
    referenceMode: ReferenceModeSchema,
    action: z.literal("insert"),
    dataType: z.enum(["markdown", "dom"]).optional().describe("Data format"),
    data: z.string().optional().describe("Block content"),
    nextID: z.string().optional().describe("Next block ID"),
    previousID: z.string().optional().describe("Previous block ID"),
    parentID: z.string().optional().describe("Parent block or document ID"),
    blocks: z.array(z.object({
        dataType: z.enum(["markdown", "dom"]).describe("Data format"),
        data: z.string().describe("Block content"),
        nextID: z.string().optional().describe("Next block ID"),
        previousID: z.string().optional().describe("Previous block ID"),
        parentID: z.string().optional().describe("Parent block or document ID"),
    })).min(1).optional().describe("Blocks to insert. Item-level anchors override top-level parentID/previousID/nextID."),
}).superRefine((value, ctx) => {
    const batch = Array.isArray(value.blocks);
    if (batch) {
        if (value.dataType || value.data) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Provide either blocks or single insert data, not both.", path: ["blocks"] });
        }
        value.blocks!.forEach((block, index) => {
            if (block.nextID || block.previousID || block.parentID || value.nextID || value.previousID || value.parentID) return;
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["blocks", index, "previousID"], message: "Provide nextID, previousID, or parentID for each block, or set a top-level parentID/previousID/nextID." });
        });
        return;
    }
    if (!value.dataType) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "dataType is required for single insert.", path: ["dataType"] });
    if (value.data === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "data is required for single insert.", path: ["data"] });
});

export const BlockPrependSchema = z.object({
    referenceMode: ReferenceModeSchema,
    action: z.literal("prepend"),
    dataType: z.enum(["markdown", "dom"]).describe("Data format"),
    data: z.string().describe("Block content"),
    parentID: z.string().describe("Parent block or document ID"),
});

export const BlockAppendSchema = z.object({
    referenceMode: ReferenceModeSchema,
    action: z.literal("append"),
    dataType: z.enum(["markdown", "dom"]).describe("Data format"),
    data: z.string().describe("Block content"),
    parentID: z.string().describe("Parent block or document ID"),
});

export const BlockUpdateSchema = z.object({
    referenceMode: ReferenceModeSchema,
    action: z.literal("update"),
    editKind: z.enum(["editorial", "substantive"]).optional().describe("仅标点或排版调整可声明 editorial，服务端独立核对"),
    dataType: z.enum(["markdown", "dom"]).optional().describe("Data format"),
    data: z.string().optional().describe("New block content"),
    id: z.string().optional().describe("Block ID"),
    items: z.array(z.object({
        id: z.string().describe("Block ID"),
        dataType: z.enum(["markdown", "dom"]).describe("Data format"),
        data: z.string().describe("Replacement block content"),
        expectedType: z.enum(['p', 'h', 't']).optional().describe('稳定块更新须指明原有类型；逐项核对段落、标题或普通表格与新 Markdown 类型一致。'),
    }).strict()).min(1).optional().describe("Blocks to update"),
}).superRefine((value, ctx) => {
    if (Array.isArray(value.items)) {
        if (new Set(value.items.map(item => item.id)).size !== value.items.length) {
            ctx.addIssue({ code: 'custom', path: ['items'], message: '同一批次不能重复更新同一块。' });
        }
        if (value.id || value.dataType || value.data !== undefined) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Provide either items or single update fields, not both.", path: ["items"] });
        }
        return;
    }
    if (!value.id) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "id is required for single update.", path: ["id"] });
    if (!value.dataType) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "dataType is required for single update.", path: ["dataType"] });
    if (value.data === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "data is required for single update.", path: ["data"] });
});

export const BlockReplaceSchema = z.object({
    referenceMode: ReferenceModeSchema,
    action: z.literal("replace"),
    id: z.string().describe("Block ID"),
    mode: z.literal("kramdown_raw").optional().describe("在指定段落或表格中精确替换 Markdown，可跨行内公式、代码和块引用"),
    editKind: z.enum(["editorial", "substantive"]).optional().describe("仅标点或排版调整可声明 editorial，服务端独立核对"),
    edit: z.union([
        FsReplaceEditSchema,
        z.array(FsReplaceEditSchema).min(1),
    ]).describe("One replacement edit or an array of edits to apply sequentially within the same block kramdown"),
});

const TableCellValueSchema = z.string().max(4_000).refine(value => !/[\r\n\0]/u.test(value), '单元格只接受单行 Markdown。');
const TableColumnSchema = z.number().int().min(1).max(128);

export const BlockPatchTableSchema = z.object({
    action: z.literal('patch_table'),
    id: z.string().regex(/^\d{14}-[a-z0-9]{7}$/u).describe('普通表格的块 ID'),
    appendRows: z.array(z.array(TableCellValueSchema).min(1).max(128)).min(1).max(50).optional()
        .describe('追加到表尾的数据行，列数须与表头一致'),
    updateCells: z.array(z.object({
        rowIndex: z.number().int().min(1).optional().describe('数据行号，从 1 开始，不计表头'),
        matchRow: z.object({ col: TableColumnSchema, equals: z.string().max(4_000) }).strict().optional()
            .describe('在原表中按指定列的显示文本精确匹配唯一数据行，列号从 1 开始'),
        col: TableColumnSchema.describe('要更新的列号，从 1 开始'),
        value: TableCellValueSchema.describe('新值为单行 Markdown'),
    }).strict().refine(({ rowIndex, matchRow }) => (rowIndex === undefined) !== (matchRow === undefined), {
        message: 'rowIndex 与 matchRow 必须且只能提供一个。',
    })).min(1).max(50).optional(),
}).refine(({ appendRows, updateCells }) => appendRows !== undefined || updateCells !== undefined, {
    message: '至少提供 appendRows 或 updateCells。',
});

export const BlockMoveSchema = z.object({
    action: z.literal("move"),
    id: z.string().optional().describe("Single block ID"),
    ids: z.array(z.string()).min(1).optional().describe("Multiple block IDs to move as a group. Pass IDs in the desired final order; the tool calls SiYuan's low-level move API from last to first internally to preserve that order."),
    previousID: z.string().optional().describe("Previous block ID"),
    parentID: z.string().optional().describe("New parent block ID"),
}).superRefine((value, ctx) => {
    if ((value.id && value.ids) || (!value.id && !value.ids)) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide exactly one of id or ids.",
            path: ["id"],
        });
    }
    if (!value.previousID && !value.parentID) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide previousID, parentID, or both to describe the destination.",
            path: ["previousID"],
        });
    }
});

export const BlockGetKramdownSchema = z.object({
    action: z.literal("get_kramdown"),
    id: z.string().describe("Block ID or document ID"),
});

export const BlockBatchKramdownSchema = z.object({
    action: z.literal("batch_kramdown"),
    ids: z.array(z.string().min(1)).min(1).max(20).describe("Block or document IDs. Results preserve this input order, including duplicate IDs."),
    mode: z.enum(["md", "textmark"]).optional().describe('Kramdown export mode: "md" (default) or "textmark"'),
});

export const BlockGetChildrenSchema = z.object({
    action: z.literal("get_children"),
    id: z.string().describe("Block ID or document ID"),
    page: z.number().int().min(1).optional().describe('Page number (1-based), default 1'),
    pageSize: z.number().int().min(1).max(200).optional().describe('Items per page, default 50'),
});

export const BlockTransferReferencesSchema = z.object({
    action: z.literal("transfer_references"),
    fromID: z.string().describe("Source block ID"),
    toID: z.string().describe("Target block ID"),
    refIDs: z.array(z.string()).optional().describe("Reference block IDs"),
});

const BlockSetAttrsItemSchema = z.object({
    id: z.string().min(1).describe("Block ID"),
    attrs: z.record(z.string(), z.string()).describe("Block attributes"),
    verification: KnowledgeVerificationProofSchema.optional().describe('原位晋级或解除过期标记时重新实算的核验凭据。'),
});

export const BlockSetAttrsSchema = z.object({
    action: z.literal("set_attrs"),
    id: z.string().min(1).optional().describe("Single block ID"),
    attrs: z.record(z.string(), z.string()).optional().describe("Single-block attributes"),
    verification: KnowledgeVerificationProofSchema.optional().describe('单块原位核验的结构化凭据，和 items 互斥。'),
    items: z.array(BlockSetAttrsItemSchema).min(1).max(100).optional().describe("Atomic batch of block attribute updates"),
}).superRefine((value, ctx) => {
    const hasSingle = typeof value.id === "string" || value.attrs !== undefined || value.verification !== undefined;
    const hasBatch = value.items !== undefined;
    if (hasSingle === hasBatch || (hasSingle && (!value.id || !value.attrs))) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide either id + attrs or items, but not both.",
        });
    }
    if (value.items && new Set(value.items.map((item) => item.id)).size !== value.items.length) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["items"],
            message: "items must not contain duplicate block IDs.",
        });
    }
});

export const BlockGetAttrsSchema = z.object({
    action: z.literal("get_attrs"),
    id: z.string().describe("Block ID"),
});

export const BlockInfoSchema = z.object({
    action: z.literal("info"),
    id: z.string().describe("Block ID"),
});

export const BlockBreadcrumbSchema = z.object({
    action: z.literal("breadcrumb"),
    id: z.string().describe("Block ID"),
    excludeTypes: z.array(z.string()).optional().describe("Optional block types to exclude from the breadcrumb"),
});

export const BlockDomSchema = z.object({
    action: z.literal("dom"),
    id: z.string().describe("Block ID"),
});

export const BlockDocsInfoSchema = z.object({
    action: z.literal("docs_info"),
    id: z.string().optional().describe("Single document/block ID"),
    ids: z.array(z.string()).min(1).optional().describe("Document IDs"),
    refCount: z.boolean().optional().describe("When true, include reference counts"),
    av: z.boolean().optional().describe("When true, include AV metadata"),
}).superRefine((value, ctx) => {
    if ((value.id && value.ids) || (!value.id && !value.ids)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Provide exactly one of id or ids.", path: ["ids"] });
    }
});

const AvValueTypeSchema = z.enum(["text", "number", "date", "checkbox", "select", "multi_select", "relation", "url", "email", "phone", "mAsset"]);

const AvAssetItemSchema = z.object({
    type: z.enum(["image", "file"]).describe("Asset entry type"),
    content: z.string().describe("Asset path stored by SiYuan, e.g. assets/foo.png"),
    name: z.string().optional().describe("Optional display name"),
});

const AvSetCellValueFieldsBaseSchema = z.object({
    valueType: AvValueTypeSchema.describe("Cell value type"),
    text: z.string().optional().describe("Text value for valueType=text"),
    number: z.number().optional().describe("Number value for valueType=number"),
    numberFormat: z.string().optional().describe("Optional number format such as commas, percent, USD, or CNY"),
    date: z.union([z.string(), z.number()]).optional().describe("Date/time value as ISO text or epoch milliseconds for valueType=date"),
    endDate: z.union([z.string(), z.number()]).optional().describe("Optional end date as ISO text or epoch milliseconds for ranged dates"),
    includeTime: z.boolean().optional().describe("When false, store the date without a time component"),
    checked: z.boolean().optional().describe("Checkbox state for valueType=checkbox"),
    option: z.string().optional().describe("Selected option label for valueType=select"),
    options: z.array(z.string()).optional().describe("Selected option labels for valueType=multi_select"),
    relationBlockIDs: z.array(z.string()).optional().describe("Related block IDs for valueType=relation"),
    url: z.string().optional().describe("URL value for valueType=url"),
    email: z.string().optional().describe("Email value for valueType=email"),
    phone: z.string().optional().describe("Phone value for valueType=phone"),
    assets: z.array(AvAssetItemSchema).optional().describe("Asset entries for valueType=mAsset"),
});

const AvSetCellValueFieldsSchema = AvSetCellValueFieldsBaseSchema.superRefine((value, ctx) => {
    const fieldByType: Record<z.infer<typeof AvValueTypeSchema>, keyof typeof value> = {
        text: "text",
        number: "number",
        date: "date",
        checkbox: "checked",
        select: "option",
        multi_select: "options",
        relation: "relationBlockIDs",
        url: "url",
        email: "email",
        phone: "phone",
        mAsset: "assets",
    };

    const expectedField = fieldByType[value.valueType];
    if (value[expectedField] === undefined) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${String(expectedField)} is required when valueType="${value.valueType}".`,
            path: [expectedField],
        });
    }
});

export const AvCellUpdateItemSchema = z.object({
    rowID: z.string().describe("Row item ID"),
    columnID: z.string().describe("Column key ID"),
}).and(AvSetCellValueFieldsSchema);

const AvAutomationIDSchema = z.string().min(1).max(256);
const AvAutomationTemplateSchema = z.string().max(8192).refine(value => new TextEncoder().encode(value).byteLength <= 8192, "模板的 UTF-8 编码不得超过 8 KiB");
const AvAutomationContentSchema = z.object({ content: z.string().max(65536).describe("字段文本") }).strict();
export const AvAutomationValueSchema = z.object({
    type: z.enum(["block", "text", "number", "date", "select", "mSelect", "url", "email", "phone", "checkbox"]).describe("允许的文本知识字段类型；不接受关联和资源值"),
    id: AvAutomationIDSchema.optional().describe("值标识"),
    keyID: AvAutomationIDSchema.optional().describe("字段标识"),
    blockID: AvAutomationIDSchema.optional().describe("条目标识"),
    block: AvAutomationContentSchema.optional().describe("主键文本"),
    text: AvAutomationContentSchema.optional().describe("文本载荷"),
    url: AvAutomationContentSchema.optional().describe("链接载荷"),
    email: AvAutomationContentSchema.optional().describe("邮箱载荷"),
    phone: AvAutomationContentSchema.optional().describe("电话载荷"),
    number: z.object({ content: z.number().finite(), isNotEmpty: z.boolean(), format: z.string().max(128).optional(), formattedContent: z.string().max(1024).optional() }).strict().optional().describe("数字载荷"),
    date: z.object({ content: z.number().int(), isNotEmpty: z.boolean(), hasEndDate: z.boolean().optional(), isNotTime: z.boolean().optional(), content2: z.number().int().optional(), isNotEmpty2: z.boolean().optional(), formattedContent: z.string().max(1024).optional() }).strict().optional().describe("日期载荷，时间单位为毫秒"),
    mSelect: z.array(z.object({ content: z.string().max(1024), color: z.string().max(128).optional() }).strict()).max(1000).optional().describe("已存在的选项"),
    checkbox: z.object({ checked: z.boolean() }).strict().optional().describe("复选框载荷"),
}).strict();
export const AvAutomationRelativeDateSchema = z.object({ count: z.number().int().min(-100000).max(100000), unit: z.number().int().min(0).max(10), direction: z.number().int().min(-1).max(1) }).strict();
const AvAutomationFilterFields = {
    column: AvAutomationIDSchema.optional().describe("筛选字段标识"),
    valueSource: z.enum(["stored", "rendered"]).optional().describe("使用保存值或显示值"),
    quantifier: z.string().max(32).optional().describe("内核筛选量词"),
    operator: z.enum(["", "=", "!=", ">", ">=", "<", "<=", "Contains", "Does not contains", "Contains any item", "Does not contain any item", "Is empty", "Is not empty", "Starts with", "Ends with", "Is between", "Is true", "Is false"]).optional().describe("内核筛选运算符"),
    value: AvAutomationValueSchema.nullable().optional().describe("筛选值"),
    relativeDate: AvAutomationRelativeDateSchema.optional().describe("相对日期条件"),
    relativeDate2: AvAutomationRelativeDateSchema.optional().describe("第二个相对日期条件"),
    dateEndpoint: z.enum(["start", "end"]).optional().describe("日期范围端点"),
    combination: z.enum(["and", "or"]).optional().describe("条件组合方式"),
};
const AvAutomationFilterSchema = z.object({
    ...AvAutomationFilterFields,
    filters: z.array(z.object(AvAutomationFilterFields).strict()).max(100).optional().describe("嵌套筛选条件，最多一层"),
}).strict();
const AvAutomationFieldSchema = z.object({
    mode: z.enum(["static", "source", "currentTime", "triggerItem", "template"]).describe("赋值方式；关联和资源目标不在本插件支持范围内"),
    keyID: AvAutomationIDSchema.optional().describe("源字段标识"),
    value: AvAutomationValueSchema.optional().describe("固定值"),
    template: AvAutomationTemplateSchema.optional().describe("原生 .action 模板；UTF-8 编码不得超过 8 KiB"),
}).strict();
export const AvAutomationConfigSchema = z.object({
    spec: z.number().int().min(1).max(8).describe("原生格式 1—8；深度至少 5、属性名匹配 6、排除选中文档 7、引用条件 8；5—8 需要思源 3.8.9"),
    rules: z.array(z.object({
        id: z.string().regex(/^\d{14}-[a-z0-9]{7}$/).describe("符合思源块标识格式的规则标识"),
        name: z.string().min(1).max(512).describe("规则名称"),
        enabled: z.boolean().describe("是否启用"),
        trigger: z.enum(["added", "changed", "block"]).describe("条目新增、字段修改或来源块匹配"),
        keyID: AvAutomationIDSchema.optional().describe("监听的字段标识"),
        conditions: z.array(AvAutomationFilterSchema).max(100).optional().describe("条目条件"),
        actions: z.array(z.object({
            type: z.enum(["add", "edit", "collect"]).describe("新增游离条目、编辑或收集来源块"),
            target: z.enum(["current", "related", "filtered"]).describe("当前库、关联条目或指定库筛选结果"),
            avID: AvAutomationIDSchema.optional().describe("目标数据库标识"),
            relationKeyID: AvAutomationIDSchema.optional().describe("选择关联条目的源关联字段标识"),
            filters: z.array(AvAutomationFilterSchema).max(100).optional().describe("目标条目筛选条件；空数组匹配全部"),
            fields: z.record(AvAutomationIDSchema, AvAutomationFieldSchema).refine(v => Object.keys(v).length <= 100, "一次操作最多赋值 100 个字段").describe("目标字段标识到赋值规则的映射"),
        }).strict()).min(1).max(20).describe("自动执行的操作，最多 20 项"),
        blockSource: z.object({
            notebookIDs: z.array(AvAutomationIDSchema).max(100).optional().describe("监听笔记本范围"),
            documentIDs: z.array(AvAutomationIDSchema).max(100).optional().describe("监听文档及子文档范围"),
            documentDepth: z.number().int().min(0).max(64).optional().describe("选中文档下的子文档深度，0 仅选中文档；省略不限制"),
            includeSelectedDocuments: z.boolean().optional().describe("是否包含选中文档自身；false 至少需要格式 7"),
            referenceID: AvAutomationIDSchema.optional().describe("只收集引用此块或文档内部块的正文来源；至少需要格式 8"),
            types: z.array(z.string().min(1).max(128)).max(100).optional().describe("来源块类型或子类型"),
            tags: z.array(z.string().min(1).max(512)).max(20).optional().describe("精确匹配的标签"),
            attributes: z.array(z.object({ name: z.string().min(1).max(256), nameOperator: z.enum(["", "equals", "contains", "regex"]).optional(), operator: z.enum(["equals", "contains", "exists", "notExists"]), value: z.string().max(65536).optional() }).strict()).max(20).optional().describe("来源块属性条件"),
            tagMatch: z.enum(["", "and", "or"]).optional().describe("标签匹配方式"),
            tagTarget: z.enum(["", "block", "container"]).optional().describe("标签来源、直接块或最近合格容器"),
            attributeMatch: z.enum(["", "and", "or"]).optional().describe("属性匹配方式"),
        }).strict().refine(value => (value.notebookIDs?.length ?? 0) + (value.documentIDs?.length ?? 0) >= 1 && (value.notebookIDs?.length ?? 0) + (value.documentIDs?.length ?? 0) <= 100, "来源笔记本与文档合计应为 1 至 100 项").optional().describe("块收集来源范围"),
        timeZone: z.string().min(1).max(128).optional().describe("IANA 时区，例如 Asia/Shanghai"),
        notifyOnSuccess: z.boolean().optional().describe("实际产生变更后是否发送成功通知"),
    }).strict()).max(100).describe("完整规则列表；空数组删除全部规则配置但保留既有条目"),
}).strict().superRefine((config, ctx) => {
    for (const [index, rule] of config.rules.entries()) {
        const source = rule.blockSource;
        const required = source?.referenceID ? 8
            : source?.includeSelectedDocuments === false ? 7
            : source?.attributes?.some(attr => attr.nameOperator && attr.nameOperator !== 'equals') ? 6
            : source?.documentDepth !== undefined ? 5
            : source?.tagTarget ? 4
            : source?.tagMatch === 'or' || source?.attributeMatch === 'or' || source?.types?.some(type => type.includes(':')) ? 3
            : rule.actions.some(action => Object.values(action.fields).some(field => field.mode === 'template')) ? 2 : 1;
        if (config.spec < required) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `规则需要自动化格式至少为 ${required}。`, path: ['rules', index] });
    }
});
export const AvGetAutomationsSchema = z.object({ action: z.literal("get_automations"), avID: AvAutomationIDSchema.describe("数据库标识"), blockID: AvAutomationIDSchema.optional().describe("准确的数据库块上下文") });
export const AvSetAutomationsSchema = z.object({ action: z.literal("set_automations"), avID: AvAutomationIDSchema.describe("数据库标识"), blockID: AvAutomationIDSchema.optional().describe("准确的数据库块上下文"), config: AvAutomationConfigSchema.describe("整体保存的规则配置；请先读取旧配置") });
export const AvPreviewCollectionSchema = z.object({ action: z.literal("preview_collection"), avID: AvAutomationIDSchema.describe("数据库标识"), blockID: AvAutomationIDSchema.optional().describe("准确的数据库块上下文"), ruleID: AvAutomationIDSchema.describe("已保存且启用的块收集规则标识"), page: z.number().int().min(1).max(100000).optional().describe("页码，从 1 开始，每页最多 100 块") });
export const AvCollectBlocksSchema = z.object({ action: z.literal("collect_blocks"), avID: AvAutomationIDSchema.describe("数据库标识"), blockID: AvAutomationIDSchema.optional().describe("准确的数据库块上下文"), ruleID: AvAutomationIDSchema.describe("已保存且启用的块收集规则标识"), blockIDs: z.array(AvAutomationIDSchema).min(1).max(100).describe("预览后明确选择收集的来源块；逐块要求写权限") });
export const AvPreviewTemplateSchema = z.object({
    action: z.literal("preview_template"), avID: AvAutomationIDSchema.describe("源数据库标识"), blockID: AvAutomationIDSchema.optional().describe("准确的数据库块上下文"),
    targetAvID: AvAutomationIDSchema.optional().describe("目标数据库标识，默认使用源数据库"), itemID: AvAutomationIDSchema.describe("实际源条目标识"), keyID: AvAutomationIDSchema.describe("目标字段标识"),
    template: AvAutomationTemplateSchema.describe("只求值不持久化的原生 .action 模板"), timeZone: z.string().min(1).max(128).describe("IANA 时区"), triggerTime: z.string().max(128).optional().describe("可选 ISO 触发时间"),
    inputs: z.record(AvAutomationIDSchema, z.string().max(65536)).refine(v => Object.keys(v).length <= 100, "最多覆盖 100 个输入").optional().describe("仅覆盖本次预览的字段输入"),
});

export const AvGetSchema = z.object({
    action: z.literal("get"),
    id: z.string().describe("Attribute view ID"),
    blockID: z.string().optional().describe("Optional database block ID for exact context or fallback permission resolution"),
});

export const AvRenderSchema = z.object({
    action: z.literal("render"),
    id: z.string().optional().describe("Attribute view ID for render/get-style operations; use id here, not avID. Omit only with createIfNotExist=true to let MCP generate one"),
    blockID: z.string().optional().describe("Optional database block ID; required when creating a new AV"),
    viewID: z.string().optional().describe("Optional target view ID"),
    page: z.number().int().min(1).optional().describe("Page number (1-based), default 1"),
    pageSize: z.number().int().optional().describe("Rows per page; default 10. Use query to narrow results before increasing it; -1 keeps the kernel all-rows compatibility mode"),
    query: z.string().optional().describe("Optional row query filter"),
    groupPaging: z.record(z.string(), z.unknown()).optional().describe("Optional group paging map passed through to SiYuan"),
    nested: z.object({
        expandedIDs: z.array(AvAutomationIDSchema).optional(),
        groupExpandedIDs: z.record(z.string(), z.array(AvAutomationIDSchema)).optional(),
        childPaging: z.record(z.string(), z.object({ page: z.number().int().min(1), pageSize: z.number().int().min(1).max(200) }).strict()).optional(),
    }).strict().optional().describe("思源 3.8.10 子条目树形读取；省略时保持平铺。按父条目标识展开，分组分页键为 groupID/parentID"),
    createIfNotExist: z.boolean().optional().describe("Create the default view only when explicitly true; provide blockID when creating a new AV"),
    ignoreRows: z.boolean().optional().describe("Return view/schema metadata without row values to reduce output size"),
    temporarySort: z.object({ column: AvAutomationIDSchema.describe("临时排序字段标识"), order: z.enum(["ASC", "DESC"]).describe("升序或降序"), valueSource: z.enum(["stored", "rendered"]).optional().describe("按保存值或显示值排序"), dateEndpoint: z.enum(["start", "end"]).optional().describe("日期范围端点") }).strict().optional().describe("仅影响本次渲染，不修改视图排序配置"),
    verbose: z.boolean().optional().describe("Include raw kernel rows in data[] in addition to the compact table; default false"),
});

export const AvGetAttributeViewKeysSchema = z.object({
    action: z.literal("get_attribute_view_keys"),
    id: z.string().describe("Attribute view ID"),
});

export const AvGetAttributeViewFilterSortSchema = z.object({
    action: z.literal("get_attribute_view_filter_sort"),
    id: z.string().describe("Attribute view ID"),
    blockID: z.string().optional().describe("Database block ID (optional)"),
});

export const AvSearchSchema = z.object({
    action: z.literal("search"),
    keyword: z.string().describe("Keyword to search in attribute view names"),
    excludes: z.array(z.string()).optional().describe("Optional AV IDs to exclude"),
});

export const AvRenameSchema = z.object({
    action: z.literal("rename"),
    avID: z.string().describe("Attribute view ID"),
    blockID: z.string().optional().describe("Registered database block ID for explicit database-block context"),
    name: z.string().trim().min(1).max(512).describe("New database name"),
});

export const AvAddRowsSchema = z.object({
    action: z.literal("add_rows"),
    avID: z.string().describe("Attribute view ID"),
    blockIDs: z.array(z.string()).optional().describe("Existing block IDs to add as bound rows"),
    primaryKeyTexts: z.array(z.string()).optional().describe("Plain-text primary key values to add as detached rows"),
    blockID: z.string().optional().describe("Optional database block ID used to pin a specific database-block view context"),
    viewID: z.string().optional().describe("Optional target view ID"),
    groupID: z.string().optional().describe("Optional target group ID"),
    previousID: z.string().optional().describe("Optional previous row item ID"),
    ignoreDefaultFill: z.boolean().optional().describe("When true, skip view/group default value filling"),
}).superRefine((value, ctx) => {
    if ((value.blockIDs?.length ?? 0) === 0 && (value.primaryKeyTexts?.length ?? 0) === 0) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide at least one blockID or primaryKeyText.",
            path: ["blockIDs"],
        });
    }
});

export const AvRemoveRowsSchema = z.object({
    action: z.literal("remove_rows"),
    avID: z.string().describe("Attribute view ID"),
    blockID: z.string().optional().describe("Registered database block ID for explicit database-block context"),
    srcIDs: z.array(z.string()).min(1).describe("Bound row block/item IDs to remove"),
});

export const AvAddColumnSchema = z.object({
    action: z.literal("add_column"),
    avID: z.string().describe("Attribute view ID"),
    blockID: z.string().optional().describe("Registered database block ID for explicit database-block context"),
    keyID: z.string().optional().describe("Optional new column key ID; MCP generates one when omitted"),
    keyName: z.string().describe("New column name"),
    keyType: z.enum(["text", "number", "date", "select", "mSelect", "url", "email", "phone", "mAsset", "template", "created", "updated", "checkbox", "relation", "rollup", "lineNumber"]).describe("Column type"),
    keyIcon: z.string().optional().describe("Optional column icon"),
    previousKeyID: z.string().optional().describe("Insert after this existing column key ID"),
});

export const AvRemoveColumnSchema = z.object({
    action: z.literal("remove_column"),
    avID: z.string().describe("Attribute view ID"),
    blockID: z.string().optional().describe("Registered database block ID for explicit database-block context"),
    keyID: z.string().optional().describe("Column key ID"),
    columnID: z.string().optional().describe("Alias of keyID"),
    removeRelationDest: z.boolean().optional().describe("Also remove reverse relation metadata when deleting a relation column"),
}).superRefine((value, ctx) => {
    if (!value.keyID && !value.columnID) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide keyID or columnID.",
            path: ['keyID'],
        });
    }
});

export const AvSetCellsSchema = z.object({
    action: z.literal("set_cells"),
    avID: z.string().describe("Attribute view ID"),
    blockID: z.string().optional().describe("Registered database block ID for explicit database-block context"),
    cells: z.array(AvCellUpdateItemSchema).min(1).optional().describe("Cell updates"),
    items: z.array(AvCellUpdateItemSchema).min(1).optional().describe("Alias for cells"),
    rowID: z.string().optional().describe("Single-cell row item ID"),
    columnID: z.string().optional().describe("Single-cell column key ID"),
}).and(AvSetCellValueFieldsBaseSchema.partial()).superRefine((value, ctx) => {
    const cells = value.cells ?? value.items;
    const hasCells = Array.isArray(cells);
    const hasSingle = typeof value.rowID === "string" || typeof value.columnID === "string" || typeof value.valueType === "string";

    if (hasCells && hasSingle) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide either cells/items or single-cell fields, not both.",
            path: ["cells"],
        });
        return;
    }

    if (!hasCells) {
        if (!value.rowID) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: "rowID is required for single-cell set_cells calls.", path: ["rowID"] });
        }
        if (!value.columnID) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: "columnID is required for single-cell set_cells calls.", path: ["columnID"] });
        }
        if (!value.valueType) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: "valueType is required for single-cell set_cells calls.", path: ["valueType"] });
            return;
        }

        const checked = AvSetCellValueFieldsSchema.safeParse(value);
        if (!checked.success) {
            for (const issue of checked.error.issues) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: issue.message,
                    path: issue.path,
                });
            }
        }
    }
});

export const AvDuplicateSchema = z.object({
    action: z.literal("duplicate"),
    avID: z.string().describe("Source attribute view ID"),
    blockID: z.string().optional().describe("Optional source database block ID used as exact context and default insertion target"),
    previousID: z.string().optional().describe("Optional block ID to insert the duplicated mirror database block after"),
});

export const AvGetPrimaryKeyValuesSchema = z.object({
    action: z.literal("get_primary_key_values"),
    avID: z.string().describe("Attribute view ID"),
    keyword: z.string().optional().describe("Optional keyword filter for primary key values"),
    page: z.number().int().min(1).optional().describe("Page number (1-based), default 1"),
    pageSize: z.number().int().min(1).optional().describe("Rows per page, default all"),
});

const ProjectCoreFileSchema = z.object({
    relativePath: z.string().min(1).describe("Project-relative core file path. Absolute paths and parent traversal are rejected."),
    role: z.enum(PROJECT_SOURCE_ROLES).describe("Core file role: source, data, output, manuscript, evidence, or config."),
});

const ProjectExclusionRuleSchema = z.object({
    relativePath: z.string().min(1).describe("Project-relative file or directory prefix to exclude from the manifest."),
    reason: z.string().min(1).max(200).describe("Human-readable reason for excluding this path prefix."),
});

const ProjectManifestBudgetShape = {
    maxEntries: z.number().int().min(1).max(50000).optional().describe('扫描条目上限，默认 20000。'),
    maxHashBytes: z.number().int().min(1).max(536870912).optional().describe('单个核心文件的哈希读取上限，默认 64 MiB。'),
    maxTotalHashBytes: z.number().int().min(1).max(2147483648).optional().describe('核心文件的总哈希读取上限，默认 512 MiB。'),
};

export const FileRegisterProjectSourceSchema = z.object({
    action: z.literal("register_project_source"),
    projectId: z.string().min(3).max(128).describe("Stable portable project identifier. Use the same value across machines."),
    workspaceRoot: z.string().min(1).describe("Absolute local project root. It is stored only in the plugin-controlled host binding."),
    sourceKind: z.enum(PROJECT_SOURCE_KINDS).describe("Source identity kind: git or directory."),
    hubBlockId: z.string().regex(/^\d{14}-[a-z0-9]{7}$/).optional().describe("Stable SiYuan block ID of the project knowledge hub."),
    manifestBlockId: z.string().regex(/^\d{14}-[a-z0-9]{7}$/).optional().describe("Stable SiYuan block ID of the source-manifest note or summary."),
    repository: z.string().min(1).optional().describe("Portable repository identity. Git registrations verify it against remote.origin.url when both are available."),
    coverage: z.enum(PROJECT_SOURCE_COVERAGES).optional().describe("Manifest coverage: tracked, complete, curated, or partial. Defaults to tracked for Git and complete for directories."),
    access: z.enum(PROJECT_SOURCE_ACCESSES).optional().describe("Declared host binding access. 0.9.1 still exposes no project-source content write action."),
    coreFiles: z.array(ProjectCoreFileSchema).max(1000).optional().describe("Explicit A-tier core files and roles. The scanner does not infer research importance from filenames."),
    includePaths: z.array(z.string().min(1)).max(1000).optional().describe("Explicit project-relative roots for curated or partial coverage."),
    exclusions: z.array(ProjectExclusionRuleSchema).max(1000).optional().describe("Additional project-relative exclusions with reasons. Built-in cache and generated directories are excluded separately."),
    scanImmediately: z.boolean().optional().describe('默认同时完成首次清单扫描；显式 false 时只登记。'),
    ...ProjectManifestBudgetShape,
});

export const FileScanProjectManifestSchema = z.object({
    action: z.literal("scan_project_manifest"),
    projectId: z.string().min(3).max(128).describe("Registered project identifier."),
    ...ProjectManifestBudgetShape,
});

export const FileIdentifyProjectSchema = z.object({
    action: z.literal("identify_project"),
    cwd: z.string().min(1).describe("Absolute current working directory supplied by the Agent host. The server matches it against current-host project bindings without storing or returning the path."),
});

export const FileResolveProjectSourceSchema = z.object({
    action: z.literal("resolve_project_source"),
    projectId: z.string().min(3).max(128).describe("Registered project identifier."),
    relativePath: z.string().min(1).describe("Project-relative path to resolve without reading file content."),
});

export const FileReadProjectSourceSchema = z.object({
    action: z.literal("read_project_source"),
    projectId: z.string().min(3).max(128).describe("Registered project identifier."),
    relativePath: z.string().min(1).describe("Exact project-relative path already listed in the current manifest."),
    offset: z.number().int().min(0).optional().describe("UTF-16 character offset after secret redaction, default 0."),
    limit: z.number().int().min(1).max(20000).optional().describe("Maximum redacted text characters returned, default 8000 and hard maximum 20000."),
});

export const FileListProjectSourcesSchema = z.object({
    action: z.literal("list_project_sources"),
    query: z.string().optional().describe("Optional project ID, repository, or hub/manifest block ID filter."),
    status: z.enum(PROJECT_SOURCE_STATUSES).optional().describe("Optional current-host binding status filter."),
    page: z.number().int().min(1).optional().describe("Page number, default 1."),
    pageSize: z.number().int().min(1).max(100).optional().describe("Projects per page, default 20."),
});

export const SearchActionSchema = z.enum(SEARCH_ACTIONS);

const LintUpdatedSchema = z.string().regex(/^\d{14}$/u);
export const SearchLintSchema = z.object({
    action: z.literal('lint'),
    notebook: z.string().regex(/^\d{14}-[a-z0-9]{7}$/u).optional().describe('审计一个可读笔记本。'),
    documentId: z.string().regex(/^\d{14}-[a-z0-9]{7}$/u).optional().describe('审计一篇可读文档。'),
    documentIds: z.array(z.string().regex(/^\d{14}-[a-z0-9]{7}$/u)).min(1).max(20).optional().describe('集中审计最多 20 篇可读文档。'),
    maxBlocks: z.number().int().min(1).max(2000).optional().describe('当前扫描块数上限，默认 500。'),
    maxFindings: z.number().int().min(1).max(300).optional().describe('返回问题数上限，默认 100。'),
    atomCharLimit: z.number().int().min(100).max(12000).optional().describe('超大原子字符阈值，默认 5000。'),
    updatedSince: LintUpdatedSchema.optional().describe('按思源内核本地时间增量巡检，包含此更新时间，格式 YYYYMMDDHHMMSS。'),
    cursor: z.object({
        scopeId: z.string().regex(/^(?:\d{14}-[a-z0-9]{7}|sha256:v1:[a-f0-9]{64})$/u),
        scopeKind: z.enum(['notebook', 'document', 'documents']),
        cutoffUpdated: LintUpdatedSchema,
        replaySince: LintUpdatedSchema,
        updatedSince: LintUpdatedSchema.optional(),
        afterUpdated: LintUpdatedSchema,
        afterId: z.string().regex(/^\d{14}-[a-z0-9]{7}$/u),
        previousPagesComplete: z.boolean(),
    }).strict().optional().describe('逐页原样传入上次的 nextCursor。'),
}).refine(value => [value.notebook, value.documentId, value.documentIds].filter(Boolean).length === 1,
    '请指定 notebook、documentId 或 documentIds 中的一项。')
    .refine(value => !value.updatedSince || !value.cursor, '续页由 cursor 携带原水位，请勿同时传 updatedSince。');

const SearchMethodNameSchema = z.enum(["keyword", "query", "query_syntax", "sql", "regex"]);
const SearchSortNameSchema = z.enum(["relevance", "date", "updated_desc", "updated_asc", "created_desc", "created_asc", "type"]);

export const SearchFulltextSchema = z.object({
    action: z.literal("fulltext"),
    query: z.string().describe("Search query string"),
    method: z.number().optional().describe("Search method: 0=keyword (default), 1=query syntax, 2=SQL, 3=regex"),
    methodName: SearchMethodNameSchema.optional().describe('Semantic alias for method: "keyword" | "query_syntax" | "sql" | "regex". The short alias "query" also maps to query syntax and overrides method when both are provided.'),
    types: z.record(z.string(), z.boolean()).optional().describe("Block type filter. Accepts full names (e.g. {\"heading\": true}) or shortcodes (e.g. {\"h\": true, \"p\": true}). Codes: d=document, h=heading, p=paragraph, l=list, i=listItem, b=blockquote, c=codeBlock, m=mathBlock, t=table, s=superBlock, html=htmlBlock, embed=embedBlock, av=databaseBlock."),
    typeShortcodes: z.array(z.string()).optional().describe("Alternative shorthand type filter as array: [\"h\",\"p\"]. Merged with types if both provided."),
    paths: z.array(z.string()).optional().describe("Restrict search to specific notebook paths"),
    groupBy: z.number().optional().describe("0=no grouping (default), 1=group by document"),
    orderBy: z.number().optional().describe("Legacy numeric sort order: 0=type, 1=created ASC, 2=created DESC, 3=updated ASC, 4=updated DESC, 5=content ASC, 6=content DESC, 7=relevance (default)"),
    sortBy: SearchSortNameSchema.optional().describe('Semantic sort alias: "relevance", "date", "updated_desc", "updated_asc", "created_desc", "created_asc", or "type". Overrides orderBy if both provided.'),
    page: z.number().optional().describe("Page number (1-based), default 1"),
    pageSize: z.number().optional().describe("Results per page, default 32, max 128"),
    parentId: z.string().optional().describe("Post-filter results to blocks whose root_id or parent_id matches this ID, scoping search within a document subtree."),
    hasTags: z.boolean().optional().describe("When true, only return blocks that have tags. When false, only return blocks without tags."),
    keywordFallback: z.boolean().optional().describe('默认在多词关键字查询首窗为空时按词元 OR 回退。设为 false 可只执行原查询。'),
    dedupe: z.boolean().optional().describe('默认折叠当前结果页中正文相同的普通块，保留各来源块 ID。设为 false 可查看独立命中。'),
    stripHtml: z.boolean().optional().describe("Legacy toggle. plainContent is now returned by default; set this when you want to emphasize plain-text-safe downstream parsing while keeping highlighted HTML content."),
});

export const SearchSemanticSchema = z.object({
    action: z.literal("semantic"),
    query: z.string().min(1).describe("Natural-language semantic search query sent to the configured embedding provider"),
    paths: z.array(z.string()).optional().describe("Restrict search to notebook IDs or storage paths"),
    types: z.record(z.string(), z.boolean()).optional().describe("Block type filter. Accepts full names or shortcodes."),
    typeShortcodes: z.array(z.string()).optional().describe("Alternative block type filter using shortcodes such as h, p, c, or av"),
    subTypes: z.record(z.string(), z.boolean()).optional().describe("Optional SiYuan block subtype filter"),
    page: z.number().int().min(1).optional().describe("Page number, default 1"),
    pageSize: z.number().int().min(1).max(128).optional().describe("Results per page, default 32, maximum 128"),
});

export const SearchImpactSchema = z.object({
    action: z.literal('impact'),
    id: z.string().regex(/^\d{14}-[a-z0-9]{7}$/).describe('可读知识块 ID，沿依赖反查受影响的研究。'),
    direction: z.enum(['upstream', 'downstream', 'both']).optional().describe('查上游依据、下游影响或分别查两侧，默认下游。'),
    includeKinds: z.array(z.enum(KNOWLEDGE_RELATION_KINDS)).min(1).max(KNOWLEDGE_RELATION_KINDS.length).optional().describe('限定正式关系种类，排除普通提及。'),
    depth: z.number().int().min(1).max(16).optional().describe('依赖层数，默认 2。'),
    limit: z.number().int().min(1).max(500).optional().describe('除根节点外最多返回的关联节点数，默认 30。'),
}).strict();

export const SearchKnowledgeSchema = z.object({
    action: z.literal("knowledge"),
    query: z.string().min(1).optional().describe('常规知识查询和 prior_art 必填。'),
    intent: z.enum(['reuse_opportunity', 'asset_links', 'relation_matrix']).optional().describe('跨项目复用候选、按登记文件路径反查原子或预查关系矩阵。均仅使用本地索引。'),
    page: z.number().int().min(1).max(10000).optional().describe('复用与文件反查的页码，默认 1。'),
    scope: z.enum(['same_project', 'cross_project', 'all']).optional().describe('复用检索范围，默认跨项目。'),
    excludeWorkstream: z.string().trim().min(1).max(256).optional().describe('排除指定工作线。'),
    problem: z.string().trim().min(1).max(2048).optional().describe('复用候选的研究问题。'),
    include: z.array(z.enum(['theorem','proof','algorithm','counterexample','dataset','simulation'])).min(1).max(6).optional().describe('复用候选的成果类别。'),
    assetPath: z.string().trim().min(1).max(4096).optional().describe('精确匹配已登记的来源路径或核验产物路径。'),
    projectId: z.string().trim().min(1).max(256).optional().describe('复用检索时指定当前项目，默认排除该项目。prior_art 和资产反查时限定来源项目。'),
    catalog: z.object({
        catalogBlockId: z.string().regex(/^\d{14}-[a-z0-9]{7}$/),
        projectId: z.string().min(1).max(256).optional(),
        offset: z.number().int().nonnegative().optional(),
        filters: z.object({
            workstream: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1).max(50)]).optional(),
            objectRole: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1).max(50)]).optional(),
            atomType: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1).max(50)]).optional(),
            verificationStatus: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1).max(50)]).optional(),
            compileStatus: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1).max(50)]).optional(),
        }).strict().optional(),
    }).strict().optional().describe('按已登记的项目知识 AV 和结构化字段限定候选；query 此时用于说明查询意图，返回绑定块供回读。'),
    localOnly: z.boolean().optional().describe('prior_art 设为 true 时只查本机关键词和命名锚点，不调用向量或精排。'),
    projectPathCursor: z.string().min(1).max(16384).optional().describe('项目 prior_art 按 priorArt.scope.nextProjectPathCursor 续查，用相同查询和范围继续。'),
    retrievalMode: z.enum(['auto', 'hybrid', 'semantic', 'prior_art']).optional().describe('默认 auto 保留本地精确直达；hybrid 合并关键词与向量候选；semantic 跳过关键词；prior_art 用 query 传拟议主张，核查范围内已有且有执行或证据核验记录的块，默认调用已配置的向量服务，localOnly=true 可关闭。'),
    dedupe: z.boolean().optional().describe('默认折叠召回窗口中正文相同的普通块，保留各来源块 ID。设为 false 可查看独立命中。'),
    includeContext: z.boolean().optional().describe('补齐前20个候选的同级相邻块、文档标题与块定位，默认 false；精排时自动补齐。'),
    includeRelations: z.boolean().optional().describe('按需返回已展示命中的一跳知识关系，含入边和出边，最多50条，默认 false。'),
    rerank: z.boolean().optional().describe('用思源已启用的 TypeSafe 决策配置对前10个文本候选精排，默认 false；失败保留原序并说明降级。'),
    pageSize: z.number().int().min(1).max(50).optional().describe("Maximum deduplicated knowledge candidates returned, default 10."),
    candidateSize: z.number().int().min(1).max(100).optional().describe("Semantic candidates requested before reference collapse and deduplication, default 30."),
    notebooks: z.array(z.string()).optional().describe("Optional notebook ID allowlist."),
    paths: z.array(z.string()).optional().describe("Optional SiYuan storage-path prefixes."),
    types: z.record(z.string(), z.boolean()).optional().describe("Optional block type filter forwarded to semantic search."),
    subTypes: z.record(z.string(), z.boolean()).optional().describe("Optional block subtype filter forwarded to semantic search."),
    includeRelatedDocuments: z.boolean().optional().describe("Attach documents that reference each candidate, default true."),
    activeScopes: z.array(z.string().min(1)).max(50).optional().describe("Optional custom-anchor-scope values for deterministic resolution when an exact alias maps to multiple readable blocks."),
    namespaceMode: z.enum(["auto", "off"]).optional().describe("Namespace resolution mode. auto (default) probes readable name/alias anchors before semantic search; off is a diagnostic baseline for retrieval evaluation."),
    lexicalFirst: z.boolean().optional().describe("Set false to skip the local lexical pre-check and always use the embedding index; intended for retrieval-evaluation baselines. Default true: when a local keyword full-text block contains every query token, it is returned without data egress."),
}).superRefine((v, ctx) => {
    if (v.localOnly && (v.retrievalMode !== 'prior_art' || v.rerank)) {
        ctx.addIssue({ code: 'custom', path: ['localOnly'], message: '本地检索用于 prior_art，不能同时启用外部精排。' });
    }
    if (v.projectPathCursor && (!v.projectId || v.retrievalMode !== 'prior_art')) {
        ctx.addIssue({ code: 'custom', path: ['projectPathCursor'], message: '续查项目路径须指定 prior_art 与原项目。' });
    }
    const fields = !v.intent ? ['query'] : v.intent === 'reuse_opportunity' ? ['problem', 'projectId']
        : v.intent === 'asset_links' ? ['assetPath'] : [];
    for (const field of fields) if (!v[field as keyof typeof v]) {
        ctx.addIssue({ code: 'custom', path: [field], message: `当前检索须提供 ${field}。` });
    }
    const allowed = new Set(['action', 'intent', ...fields,
        ...(v.intent === 'reuse_opportunity' ? ['include', 'scope', 'excludeWorkstream'] : []),
        ...(v.intent !== 'relation_matrix' ? ['projectId', 'page', 'pageSize', 'paths', 'notebooks'] : [])]);
    for (const key of Object.keys(v)) if (v.intent ? !allowed.has(key) : ['problem','include','assetPath','page','scope','excludeWorkstream'].includes(key)) {
        ctx.addIssue({ code: 'custom', path: [key], message: `当前检索不适用 ${key}。` });
    }
});

export const SearchCheckAnchorSchema = z.object({
    action: z.literal("check_anchor"),
    candidates: z.array(z.string().trim().min(1).max(2048)).min(1).max(50).describe('检查名称或别名。支持中英文逗号拆分，每次拆分后最多 50 个不同候选。'),
    candidateKind: z.enum(["name", "alias", "prior_art"]).describe("检查名称、别名或项目内先例锚点。"),
    projectId: z.string().trim().min(1).max(256).optional().describe("candidateKind=prior_art 时指定项目 ID。"),
    excludeBlockIds: z.array(z.string()).max(100).optional().describe("Existing block IDs being edited; exclude them from collision results."),
    activeScopes: z.array(z.string().min(1)).max(50).optional().describe("Optional active custom-anchor-scope values used to test deterministic scoped resolution."),
});

export const SearchListAtomsSchema = z.object({
    action: z.literal('list_atoms'),
    projectId: z.string().trim().min(1).max(256).optional().describe('精确匹配已登记的知识或来源项目 ID。'),
    rootIds: z.array(z.string().regex(/^\d{14}-[a-z0-9]{7}$/)).min(1).max(50).optional().describe('限定原子所在的根文档 ID。'),
    atomTypes: z.array(z.string().trim().min(1).max(64)).min(1).max(20).optional().describe('原子类型列表，同一字段内任意匹配。'),
    workstream: z.string().trim().min(1).max(256).optional().describe('精确匹配登记的工作线。'),
    verificationStatus: z.enum(['draft', 'source-checked', 'execution-verified', 'evidence-verified', 'deprecated']).optional().describe('筛选已登记的核验状态。'),
    page: z.number().int().min(1).max(10000).optional().describe('页码，默认 1。'),
    pageSize: z.number().int().min(1).max(50).optional().describe('每页条数，默认 20，最大 50。'),
}).strict();

export const SearchSqlSchemaSchema = z.object({
    action: z.literal("sql_schema"),
}).strict();

export const SearchQuerySqlSchema = z.object({
    action: z.literal("query_sql"),
    stmt: z.string().optional().describe("SQL SELECT statement over SiYuan index tables such as blocks, spans, assets, attributes, and refs. Raw SQL is available only when every configured notebook is readable."),
    sql: z.string().optional().describe("Semantic alias for stmt. Overrides stmt when both are provided."),
    maxRows: z.number().int().min(1).max(1000).optional().describe("Maximum rows returned, default 200 and maximum 1000. Use SQL LIMIT/OFFSET to control kernel work."),
}).superRefine((value, ctx) => {
    if (!value.stmt && !value.sql) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Provide stmt or sql.",
            path: ['stmt'],
        });
    }
});

export const SearchGetBacklinksSchema = z.object({
    action: z.literal("get_backlinks"),
    id: z.string().describe("Block or document ID to find backlinks for"),
    keyword: z.string().optional().describe("Filter backlinks by keyword"),
    databaseFilter: z.object({ avID: AvAutomationIDSchema, filters: z.array(AvAutomationFilterSchema).max(100) }).strict().optional().describe("思源 3.8.9：按数据库成员和字段过滤反链；filters 空数组仅限制库成员；只适用于 links"),
    refTreeID: z.string().optional().describe("Optional source document tree ID for the kernel backlink query; when omitted, query the global SQL index."),
    scopeRootId: z.string().optional().describe("Alias for refTreeID. Overrides refTreeID when both are provided."),
    mode: z.enum(["links", "mentions", "both"]).optional().describe('Result mode: "links", "mentions", or "both" (default).'),
});

export const SearchRefsSchema = z.object({
    action: z.literal("search_refs"),
    id: z.string().describe("Referenced block or document ID"),
    rootID: z.string().optional().describe("Optional current root document ID"),
    k: z.string().optional().describe("Keyword filter"),
    beforeLen: z.number().int().min(0).optional().describe("Context length before the reference, default 512"),
    isSquareBrackets: z.boolean().optional().describe("Search in square-bracket reference mode"),
    isDatabase: z.boolean().optional().describe("Whether the reference target is a database"),
    reqId: z.string().optional().describe("Optional passthrough request ID"),
});

export const SearchFindReplaceSchema = z.object({
    action: z.literal("find_replace"),
    k: z.string().describe("Find keyword"),
    r: z.string().describe("Replacement text; use empty string to delete matches"),
    ids: z.array(z.string()).min(1).describe("Document or block IDs to mutate"),
    paths: z.array(z.string()).optional().describe("Optional path scope list"),
    types: z.record(z.string(), z.boolean()).optional().describe("Optional block type filter"),
    method: z.number().optional().describe("Search method: 0=keyword, 1=query syntax, 2=SQL, 3=regex"),
    methodName: SearchMethodNameSchema.optional().describe('Semantic alias for method: "keyword" | "query_syntax" | "sql" | "regex". The short alias "query" also maps to query syntax and overrides method when both are provided.'),
    orderBy: z.number().optional().describe("Legacy numeric sort order"),
    sortBy: SearchSortNameSchema.optional().describe('Semantic sort alias that overrides orderBy when both are provided.'),
    groupBy: z.number().optional().describe("Grouping mode"),
    replaceTypes: z.record(z.string(), z.boolean()).optional().describe("Replace target kinds such as text, code, docTitle, blockRef"),
});

export const SearchListInvalidRefsSchema = z.object({
    action: z.literal("list_invalid_refs"),
    page: z.number().int().min(1).optional().describe("Page number (1-based)"),
    pageSize: z.number().int().min(1).max(128).optional().describe("Results per page"),
});

export const SearchCriteriaListSchema = z.object({
    action: z.literal("criteria_list"),
});

export const SearchCriteriaSaveSchema = z.object({
    action: z.literal("criteria_save"),
    name: z.string().min(1).describe("Saved-search name; an existing criterion with the same name is overwritten"),
    obj: z.record(z.string(), z.unknown()).describe("Opaque kernel search-condition object as persisted by SiYuan's search panel; pass it through verbatim, typically copied from criteria_list output"),
});

export const SearchCriteriaRemoveSchema = z.object({
    action: z.literal("criteria_remove"),
    name: z.string().min(1).describe("Saved-search name to remove"),
});

export const TagActionSchema = z.enum(TAG_ACTIONS);

export const TagListSchema = z.object({
    action: z.literal("list"),
    keyword: z.string().optional().describe("Optional keyword used to search/filter tags"),
    query: z.string().optional().describe("Alias for keyword"),
    sort: z.number().optional().describe("Optional tag sort mode"),
    ignoreMaxListHint: z.boolean().optional().describe("Ignore the maximum list hint from SiYuan"),
    app: z.string().optional().describe("Optional app identifier passed through to SiYuan"),
});

export const TagRenameSchema = z.object({
    action: z.literal("rename"),
    oldLabel: z.string().describe("Existing tag label"),
    newLabel: z.string().describe("New tag label"),
});

export const TagRemoveSchema = z.object({
    action: z.literal("remove"),
    label: z.string().describe("Tag label to remove"),
});

export const TimelineListNodesSchema = z.object({
    action: z.literal("list_nodes"),
    scope: z.enum(["global", "document", "all"]).optional().describe("未指定时，有 documentId 则按文档列出，否则列出工作区全局节点"),
    documentId: z.string().optional().describe("Required for document or all scope"),
    reconcileTags: z.boolean().optional().describe("文档范围默认只读本篇已登记索引，设为 true 时扫描仓库标签以补查索引未登记的节点"),
    page: z.number().int().min(1).optional().describe("Page number (default 1)"),
    pageSize: z.number().int().min(1).max(100).optional().describe("Nodes per page (default 50)"),
}).superRefine((value, ctx) => {
    if ((value.scope === "document" || value.scope === "all") && !value.documentId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["documentId"], message: "documentId is required for document or all scope." });
    }
});

export const TimelineCreateNodeSchema = z.object({
    action: z.literal("create_node"),
    name: z.string().trim().min(1).describe("Human-readable timeline node name"),
    scope: z.enum(["global", "document"]).describe("Create a workspace-global or document-scoped node"),
    documentId: z.string().trim().min(1).optional().describe("单篇文档的根块 ID，与 documentIds 二选一"),
    documentIds: z.array(z.string().trim().min(1)).min(1).max(20).optional()
        .describe("批量建立恢复点的文档根块 ID，共用一次仓库快照，最多 20 篇"),
}).superRefine((value, ctx) => {
    if (value.scope === "document" && Boolean(value.documentId) === Boolean(value.documentIds)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["documentId"], message: "文档范围必须且只能传 documentId 或 documentIds。" });
    }
    if (value.documentIds && (value.scope !== "document" || new Set(value.documentIds).size !== value.documentIds.length)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["documentIds"], message: "仅文档范围支持 documentIds，文档 ID 不可重复。" });
    }
});

export const TimelineCompareNodeSchema = z.object({
    action: z.literal("compare_node"),
    documentId: z.string().describe("Document ID to compare"),
    tag: z.string().min(1).describe("Timeline tag returned by create_node or list_nodes"),
    page: z.number().int().min(1).optional().describe("Changed-block page number (default 1)"),
    pageSize: z.number().int().min(1).max(100).optional().describe("Blocks per page (default 20)"),
    includeUnchanged: z.boolean().optional().describe("Include unchanged blocks in the paginated result (default false)"),
});

export const TimelineCompareRecentSchema = z.object({
    action: z.literal("compare_recent"),
    documentId: z.string().describe("Document ID to compare with its newest different SiYuan document-history checkpoint"),
    page: z.number().int().min(1).optional().describe("Changed-block page number (default 1)"),
    pageSize: z.number().int().min(1).max(100).optional().describe("Blocks per page (default 20)"),
});

export const SystemActionSchema = z.enum(SYSTEM_ACTIONS);

export const SystemChangelogSchema = z.object({
    action: z.literal("changelog"),
    version: z.string().optional().describe("Exact plugin version to read, e.g. 0.10.0 or v0.10.0"),
    fromVersion: z.string().optional().describe("Previous plugin version; returns entries newer than this version"),
    limit: z.number().int().min(1).max(50).optional().describe("Maximum number of entries to return when version is omitted"),
    includeRaw: z.boolean().optional().describe("Include raw Markdown for each returned changelog entry"),
});

export const SystemGetWriteReceiptSchema = z.object({
    action: z.literal("get_write_receipt"),
    requestId: z.string().trim().min(1).describe('原写入的 UUIDv7，仅查询账本，不执行任何写入。'),
});

export const SystemGetVersionSchema = z.object({
    action: z.literal("get_version"),
});

export const SystemGetCurrentTimeSchema = z.object({
    action: z.literal("get_current_time"),
});

const SystemFrontendSchema = z.enum(["desktop", "desktop-window", "mobile", "browser-desktop", "browser-mobile"]);

export const SystemAuditEnvironmentSchema = z.object({
    action: z.literal("audit_environment"),
    frontend: SystemFrontendSchema.optional().describe("SiYuan frontend used for plugin compatibility checks; defaults to desktop"),
    includeWorkspacePath: z.boolean().optional().describe('排查本机路径时显式启用，仅使用本机思源报告的绝对路径'),
});

export const SystemBootstrapSchema = z.object({
    action: z.literal("bootstrap"),
    playbook: z.enum(PLAYBOOK_IDS).optional().describe("读取指定任务指南，适用于无法读取 MCP 资源的客户端"),
    brief: z.boolean().optional().describe('刷新实时权限和版本，返回可访问笔记本及写安全摘要，略过能力表和资源发现。'),
    task: z.enum(PLAYBOOK_IDS).optional().describe('精简启动时只附指定任务的操作摘要。'),
}).superRefine((value, ctx) => {
    if (value.task && !value.brief) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['task'], message: '任务摘要需与 brief=true 一起使用。' });
    }
    if (value.brief && value.playbook) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['brief'], message: '读取指定指南时请省略 brief。' });
    }
});

export const SystemValidateSourceAuditSchema = z.object({
    action: z.literal("validate_source_audit"),
    inventory: z.unknown().describe("Parsed inventory.json value from an external frozen source audit"),
    usageMap: z.unknown().describe("Parsed usage-map.json value from an external frozen source audit"),
    baselinesMarkdown: z.string().min(1).max(1_000_000).describe("Exact baselines.md text containing full Git commits and SHA-256 evidence"),
});
