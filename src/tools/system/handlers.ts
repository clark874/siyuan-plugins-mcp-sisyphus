import * as notebookApi from '../../api/notebook';
import * as packagesApi from '../../api/packages';
import * as systemApi from '../../api/system';
import path from 'node:path';
import { WriteSafetyLedger } from '../../core/write-safety-ledger';
import { querySQL } from '../../api/search';
import type { SiYuanClient } from '../../api/client';
import { REQUIRED_PLUGIN_MANIFEST_PATH } from '../../cli/plugin-check';
import { buildChangelogResponse, getBundledPluginVersion } from '../../core/changelog';
import { getInvocationTransport } from '../../core/runtime';
import {
    AGENT_MEMORY_VIRTUAL_PATH,
    AV_ACTIONS,
    FILE_ACTIONS,
    LITERATURE_ACTIONS,
    FS_ACTIONS,
    PROJECT_ACTIONS,
    SEARCH_ACTIONS,
    TIMELINE_ACTIONS,
    loadToolConfigFromApiFileWithStatus,
    type CategoryToolConfig,
    type SystemAction,
} from '../../core/config';
import { getAgentMemoryStatus } from '../../core/server-instructions';
import { KNOWLEDGE_PROTOCOL } from '../../core/knowledge-update';
import { listWorkflowRoutes, readWorkflowPlaybook, workflowRecommendation } from '../../core/playbooks';
import {
    SystemAuditEnvironmentSchema,
    SystemBootstrapSchema,
    SystemChangelogSchema,
    SystemGetCurrentTimeSchema,
    SystemGetVersionSchema,
    SystemGetWriteReceiptSchema,
    SystemValidateSourceAuditSchema,
} from '../../core/types';
import { validateSourceAuditBundle } from '../../shared/source-audit-contract';
import type { ToolActionHandler } from '../internal/define-tool';
import { discoverLiteratureLibraries } from '../literature/library';
import { createJsonResult } from '../internal/shared';

function summarizeCapability<Action extends string>(config: CategoryToolConfig<Action>, actions: readonly Action[]) {
    const availability = Object.fromEntries(actions.map((action) => [
        action,
        config.enabled && config.actions[action] === true,
    ]));
    return { enabled: config.enabled && Object.values(availability).some(Boolean), actions: availability };
}

function buildBootstrapCapabilities(config: Awaited<ReturnType<typeof loadToolConfigFromApiFileWithStatus>>['config']) {
    return {
        fs: summarizeCapability(config.fs, FS_ACTIONS),
        file: summarizeCapability(config.file, FILE_ACTIONS),
        project: summarizeCapability(config.project, PROJECT_ACTIONS),
        search: summarizeCapability(config.search, SEARCH_ACTIONS),
        av: summarizeCapability(config.av, AV_ACTIONS),
        literature: summarizeCapability(config.literature, LITERATURE_ACTIONS),
        timeline: summarizeCapability(config.timeline, TIMELINE_ACTIONS),
        virtualReference: { mode: 'indirect-only', directRead: false },
    };
}

function buildBootstrapNextCalls(
    capabilities: ReturnType<typeof buildBootstrapCapabilities>,
    notebookName: string | undefined,
    memoryStatus: 'missing' | 'fresh' | 'stale',
    hasLiteratureLibrary: boolean,
) {
    const nextCalls: Array<Record<string, unknown>> = [];
    if (capabilities.project.actions.snapshot) {
        nextCalls.push({
            tool: 'project',
            action: 'snapshot',
            purpose: '接续或更新指定项目时，先读项目的当前状态、来源与待办。',
        });
        if (capabilities.file.actions.list_project_sources) {
            nextCalls.push({
                tool: 'file',
                action: 'list_project_sources',
                purpose: '尚无稳定项目 ID 时，先按项目名查登记，再以返回的 projectId 调用项目快照。',
            });
        }
    }
    if (hasLiteratureLibrary) {
        nextCalls.push({
            tool: 'literature',
            action: 'find_evidence',
            purpose: '对照经典论文、复核已知文献时先查可读目录，按 DOI 或题名定位，再回读原文。仅身份命中不能支持主张。',
        });
    }
    if (memoryStatus !== 'missing' && capabilities.fs.actions.read) {
        nextCalls.push({
            tool: 'fs',
            action: 'read',
            args: { path: AGENT_MEMORY_VIRTUAL_PATH },
            purpose: memoryStatus === 'stale'
                ? 'Read the workspace memory before planning; it is stale, so verify before relying on it'
                : 'Read the workspace memory before planning or browsing notes',
        });
    }
    if (notebookName && capabilities.fs.actions.tree) {
        nextCalls.push({
            tool: 'fs',
            action: 'tree',
            args: { path: `/${notebookName}`, maxDepth: 2 },
            purpose: 'Browse the primary readable notebook',
        });
    }
    if (capabilities.search.actions.knowledge) {
        nextCalls.push({ tool: 'search', action: 'knowledge', purpose: 'Semantic knowledge discovery with reference collapse' });
    }
    if (capabilities.search.actions.fulltext) {
        nextCalls.push({ tool: 'search', action: 'fulltext', purpose: 'Full-text search' });
    }
    if (capabilities.search.actions.query_sql) {
        nextCalls.push({ tool: 'search', action: 'query_sql', purpose: 'Read-only structured query' });
    }
    if (capabilities.av.actions.render) {
        nextCalls.push({ tool: 'av', action: 'render', purpose: 'Database render' });
    }
    if (capabilities.timeline.actions.list_nodes) {
        nextCalls.push({ tool: 'timeline', action: 'list_nodes', purpose: 'Timeline/snapshot discovery' });
    }
    return nextCalls;
}

function shallowConfiguration(raw: unknown) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { type: raw === null ? 'null' : typeof raw, keys: [] as string[] };
    }
    return { type: 'object', keys: Object.keys(raw as Record<string, unknown>).sort().slice(0, 100) };
}

function countPluginStates(plugins: Record<string, unknown>[]) {
    return {
        enabled: plugins.filter((pkg) => pkg.enabled === true).length,
        disabled: plugins.filter((pkg) => pkg.enabled !== true).length,
        incompatible: plugins.filter((pkg) => pkg.installedIncompatible === true).length,
        outdated: plugins.filter((pkg) => pkg.outdated === true).length,
    };
}

const handleChangelog: ToolActionHandler = async ({ rawArgs }) => {
    const parsed = SystemChangelogSchema.parse(rawArgs);
    return createJsonResult(buildChangelogResponse(parsed));
};

async function readPluginVersion(client: SiYuanClient) {
    if (getInvocationTransport() !== 'cli') {
        return { pluginVersion: getBundledPluginVersion(), pluginVersionSource: 'running_bundle' };
    }
    const manifest = await client.readFile(REQUIRED_PLUGIN_MANIFEST_PATH).then(text => JSON.parse(text)).catch(() => null);
    return typeof manifest?.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(manifest.version)
        ? { pluginVersion: manifest.version as string, pluginVersionSource: 'installed_manifest' }
        : { pluginVersion: null, pluginVersionSource: 'unavailable' };
}

function getLocalWorkspacePath(client: SiYuanClient, rawConf: unknown): string | null {
    const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'];
    if (!loopback.includes(new URL(client.getBaseUrl()).hostname)
        || !loopback.includes(process.env.SIYUAN_MCP_HOST ?? '127.0.0.1')) return null;
    const conf = rawConf as { conf?: { system?: { workspaceDir?: unknown } }; system?: { workspaceDir?: unknown } } | null;
    const candidates = [(conf?.conf ?? conf)?.system?.workspaceDir, process.env.SIYUAN_MCP_WORKSPACE_DIR];
    return candidates.find((value): value is string => typeof value === 'string'
        && (path.isAbsolute(value) || path.win32.isAbsolute(value))) ?? null;
}

function executionPolicy(strictMode: boolean) {
    return {
        interactiveConfirmations: false,
        autoCheckpointDestructive: strictMode,
        projectSourceMode: 'denylist_auto',
    };
}

const handleGetVersion: ToolActionHandler = async ({ client, rawArgs }) => {
    SystemGetVersionSchema.parse(rawArgs);
    const [version, plugin] = await Promise.all([systemApi.getVersion(client), readPluginVersion(client)]);
    return createJsonResult({ version, ...plugin });
};

const handleGetCurrentTime: ToolActionHandler = async ({ client, rawArgs }) => {
    SystemGetCurrentTimeSchema.parse(rawArgs);
    const currentTime = await systemApi.getCurrentTime(client);
    return createJsonResult({ currentTime, iso: new Date(currentTime).toISOString() });
};

const handleAuditEnvironment: ToolActionHandler = async ({ client, rawArgs }) => {
    const parsed = SystemAuditEnvironmentSchema.parse(rawArgs);
    const frontend = parsed.frontend ?? 'desktop';
    const [version, rawConf, packageLists, toolConfig] = await Promise.all([
        systemApi.getVersion(client),
        systemApi.getConf(client),
        Promise.all(packagesApi.INSTALLED_PACKAGE_KINDS.map((kind) => (
            packagesApi.getInstalledPackages(client, kind, '', frontend)
        ))),
        loadToolConfigFromApiFileWithStatus(client),
    ]);
    const packagesByKind = Object.fromEntries(packagesApi.INSTALLED_PACKAGE_KINDS.map((kind, index) => [
        kind,
        packageLists[index],
    ])) as Record<packagesApi.InstalledPackageKind, Record<string, unknown>[]>;
    return createJsonResult({
        readonly: true,
        executionPolicy: executionPolicy(toolConfig.config.writeSafety.strictMode),
        version,
        frontend,
        configuration: shallowConfiguration(rawConf),
        ...(parsed.includeWorkspacePath ? { workspacePath: getLocalWorkspacePath(client, rawConf) } : {}),
        packages: {
            totals: Object.fromEntries(packagesApi.INSTALLED_PACKAGE_KINDS.map((kind) => [kind, packagesByKind[kind].length])),
            plugins: countPluginStates(packagesByKind.plugin),
        },
        hints: ['只读返回配置键和扩展包数量。显式查询路径时，使用本机思源报告的工作区路径。'],
    });
};

const handleValidateSourceAudit: ToolActionHandler = async ({ rawArgs }) => {
    const parsed = SystemValidateSourceAuditSchema.parse(rawArgs);
    return createJsonResult(validateSourceAuditBundle({
        inventory: parsed.inventory,
        usageMap: parsed.usageMap,
        baselinesMarkdown: parsed.baselinesMarkdown,
    }));
};

const handleBootstrap: ToolActionHandler = async ({ client, permMgr, rawArgs }) => {
    const { brief, playbook, task } = SystemBootstrapSchema.parse(rawArgs);
    if (playbook) return createJsonResult({
        playbook: workflowRecommendation(playbook),
        markdown: readWorkflowPlaybook(playbook),
    });
    const [version, notebooksResult, toolConfigResult, plugin] = await Promise.all([
        systemApi.getVersion(client),
        notebookApi.listNotebooks(client),
        loadToolConfigFromApiFileWithStatus(client),
        readPluginVersion(client),
        permMgr.reload(),
    ]);
    const allNotebooks = notebooksResult?.notebooks ?? [];
    const notebooks = allNotebooks.flatMap((notebook) => {
        const permission = permMgr.get(notebook.id);
        if (permission === 'none') return [];
        return [{
            id: notebook.id,
            name: notebook.name,
            closed: notebook.closed,
            permission,
            readable: true,
            writable: permission === 'rw' || permission === 'rwd',
            deletable: permission === 'rwd',
        }];
    });
    const agentMemory = getAgentMemoryStatus(
        toolConfigResult.config.agentSiyuanMemoryText ?? '',
        toolConfigResult.config.agentSiyuanMemoryUpdatedAt ?? '',
    );
    const common = {
        schemaVersion: 3,
        bootstrap: true,
        operation: { action: 'system.bootstrap', readOnly: true },
        connection: {
            access: 'permission-controlled',
            readableNotebookCount: notebooks.length,
            writableNotebookCount: notebooks.filter((notebook) => notebook.writable).length,
            deletableNotebookCount: notebooks.filter((notebook) => notebook.deletable).length,
        },
        version,
        ...plugin,
        notebooks,
        restrictedNotebookCount: allNotebooks.length - notebooks.length,
        toolConfiguration: { current: toolConfigResult.ok, source: toolConfigResult.source },
        writeSafety: {
            strictMode: toolConfigResult.config.writeSafety.strictMode,
            protocol: toolConfigResult.config.writeSafety.strictMode ? 'preflight-lease-v1' : 'legacy-direct-write',
            helpResource: 'siyuan://help/write-safety',
            ...(toolConfigResult.config.writeSafety.strictMode && {
                additiveWrites: { protocol: 'request-id-only', acceptsClientUuidV7: true, preflightRequired: false },
            }),
        },
        executionPolicy: executionPolicy(toolConfigResult.config.writeSafety.strictMode),
        knowledgeProtocol: KNOWLEDGE_PROTOCOL,
        memory: {
            path: AGENT_MEMORY_VIRTUAL_PATH,
            status: agentMemory.status,
            updatedAt: agentMemory.updatedAtLabel,
            age: agentMemory.ageLabel,
            freshnessBasis: 'saved timestamp only',
            contentVerified: false,
        },
    };
    if (brief) return createJsonResult({
        ...common,
        brief: true,
        ...(task ? { task: workflowRecommendation(task), taskGuidance: readWorkflowPlaybook(task) } : {}),
        omitted: ['capabilities', 'literature', 'workflowRoutes', 'pathGuide', 'nextCalls', 'skills', 'hints'],
    });

    const capabilities = buildBootstrapCapabilities(toolConfigResult.config);
    const literature = capabilities.literature.actions.find_evidence
        ? await discoverLiteratureLibraries(client, permMgr).then(libraries => ({ status: 'available', libraries }))
            .catch(() => ({ status: 'unavailable', libraries: [] }))
        : { status: 'disabled', libraries: [] };
    const primaryOpenNotebook = notebooks.find((notebook) => !notebook.closed);
    return createJsonResult({
        ...common,
        capabilities,
        literature,
        workflowRoutes: listWorkflowRoutes(),
        workflowHelp: '按任务读取单份指南；无法读 MCP 资源时，调用 system(action="bootstrap", playbook="<id>")。',
        pathGuide: {
            workspacePath: '/Notebook/Folder/Doc (human-readable, used by fs)',
            rootPath: '/ lists all readable notebooks',
            note: 'hPath != .sy storage path != block ID',
        },
        nextCalls: buildBootstrapNextCalls(
            capabilities, primaryOpenNotebook?.name, agentMemory.status, literature.libraries.length > 0,
        ),
        skills: [
            'siyuan-mcp-sisyphus',
            'siyuan-mcp-browse-read',
            'siyuan-mcp-create-edit',
            'siyuan-mcp-search-query',
            'siyuan-mcp-knowledge-ingest',
            'siyuan-mcp-project-knowledge-compile',
            'siyuan-mcp-project-coordinator',
            'siyuan-mcp-knowledge-governance',
            'siyuan-mcp-cross-project-relation-closure',
            'siyuan-mcp-database',
            'siyuan-mcp-project-source',
            'siyuan-mcp-timeline',
            'siyuan-mcp-system-safety',
            'siyuan-mcp-markup-guide',
        ],
        hints: [
            'This response contains no token, configuration body, or plugin secrets.',
            'Prefer fs with human-readable paths for ordinary document operations.',
            'Read before writing and read back afterward. Protected destructive writes require preflight and an automatic recovery point.',
        ],
    });
};

const handleGetWriteReceipt: ToolActionHandler = async ({ client, permMgr, rawArgs }) => {
    const { requestId } = SystemGetWriteReceiptSchema.parse(rawArgs);
    const entry = await new WriteSafetyLedger(client).lookup(requestId);
    if (!entry) return createJsonResult({ requestId, found: false, transactionState: 'unknown', retriable: false,
        hint: '账本没有可用记录，不能据此判定未写入。请先核对目标，不要重复提交。' });

    // 账本还包含路径、参数哈希、错误和原回执。仅读取授权范围内的块标识，永不透传原始条目。
    const ids = entry.targetIds.filter(id => /^\d{14}-[a-z0-9]{7}$/u.test(id));
    await permMgr.reload();
    const rows = ids.length ? await querySQL(client, `SELECT id, box FROM blocks WHERE id IN ('${ids.join("','")}')`) : [];
    const visible = new Set((rows as { id: string; box: string }[]).filter(row => row.box && permMgr.canRead(row.box)).map(row => row.id));
    const targetIds = ids.filter(id => visible.has(id));
    const state = entry.state === 'committed' ? entry.result?.transactionState ?? 'committed'
        : entry.state === 'failed_before_execute' ? 'rejected' : entry.state === 'executing' ? 'executing' : 'unknown';
    const progress = entry.progress;
    const completeScope = targetIds.length === entry.targetIds.length;
    const compile = entry.tool === 'project' && entry.action === 'compile_milestone' ? entry.result : undefined;
    const stages = Array.isArray(compile?.stages)
        ? compile.stages.map(({ stage, status, requestId }) => ({ stage, status, requestId })) : undefined;
    const resumable = compile?.resumable === true || Boolean(progress && completeScope && state !== 'committed' && state !== 'rejected');
    return createJsonResult({
        requestId, found: true, operation: `${entry.tool}.${entry.action}`, transactionState: state,
        targetIds, targetsRedacted: !completeScope, updatedAt: entry.updatedAt,
        lastConfirmedStage: progress?.lastConfirmedStage ?? compile?.lastConfirmedStage ?? entry.state,
        ...(stages && { stages }),
        ...(compile?.delta && completeScope && { delta: compile.delta }),
        ...(progress && completeScope && {
            snapshotId: progress.snapshotId, taggedIds: progress.taggedIds, verifiedIds: progress.verifiedIds,
            pendingIds: targetIds.filter(id => !progress.verifiedIds.includes(id)),
        }),
        retriable: false, resumable,
        ...(resumable && !compile && { hint: '先等待执行结束。若已中断，仅以原参数和原 requestId 续接，绝不重建快照。' }),
    });
};

export const SYSTEM_ACTION_HANDLERS: Record<SystemAction, ToolActionHandler> = {
    changelog: handleChangelog,
    get_version: handleGetVersion,
    get_write_receipt: handleGetWriteReceipt,
    get_current_time: handleGetCurrentTime,
    bootstrap: handleBootstrap,
    audit_environment: handleAuditEnvironment,
    validate_source_audit: handleValidateSourceAudit,
};
