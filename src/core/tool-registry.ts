import type { SiYuanClient } from '../api/client';
import { ZodError } from 'zod';
import { RESPONSE_BUDGET_PROPERTY } from './response-budget';
import { normalizeActionAlias } from './action-aliases';
import { normalizeToolArguments } from './argument-aliases';
import { AGENT_MEMORY_VIRTUAL_PATH, isDangerousAction, TOOL_CATEGORIES, USER_RULES_VIRTUAL_PATH, type ToolCategory, type ToolConfig } from './config';
import type { PermissionManager } from './permissions';
import type { ToolResult } from '@/tools/internal/shared';
import type { OfficialMcpRuntime, OfficialMcpDiscoverySnapshot } from './official-mcp-bridge';
import { ACTION_SCHEMA_BRANCHES_KEY } from '@/tools/internal/shared';
import { PRECONDITION_FIELD, getActionSafetyPolicy } from './write-safety-policy';
import { SIGNED_LEASE } from './write-preflight-lease';

import {
    callAvTool,
    callBlockTool,
    callDocumentTool,
    callExtensionTool,
    callFileTool,
    callFsTool,
    callNotebookTool,
    callLiteratureTool,
    callProjectTool,
    callProvenanceTool,
    callSearchTool,
    callSystemTool,
    callTagTool,
    callTimelineTool,
    listAvTools,
    listBlockTools,
    listDocumentTools,
    listExtensionTools,
    listFileTools,
    listFsTools,
    listNotebookTools,
    listLiteratureTools,
    listProjectTools,
    listProvenanceTools,
    listSearchTools,
    listSystemTools,
    listTagTools,
    listTimelineTools,
    prepareExtensionTools,
} from '@/tools/index';


/**
 * Minimal tool descriptor as consumed by the MCP ListTools response.
 * The per-category list helpers emit these objects directly.
 */
export interface ToolDescriptor {
    name: string;
    title?: string;
    description?: string;
    inputSchema: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
    annotations?: {
        title?: string;
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
    };
}

export const GENERIC_TOOL_OUTPUT_SCHEMA = {
    type: 'object',
    description: 'JSON object corresponding to the tool result. Non-object values are wrapped under value.',
    additionalProperties: true,
} as const;

const TOOL_TITLES: Record<ToolCategory, string> = {
    fs: 'SiYuan Filesystem',
    notebook: 'SiYuan Notebooks',
    document: 'SiYuan Documents',
    block: 'SiYuan Blocks',
    av: 'SiYuan Databases',
    file: 'SiYuan Assets and Exports',
    project: 'SiYuan Project Memory',
    search: 'SiYuan Search',
    literature: '文献库与 Zotero',
    tag: 'SiYuan Tags',
    timeline: 'SiYuan History',
    system: 'SiYuan System',
    extension: 'SiYuan Extension Tools',
    provenance: 'Agent Session Provenance',
};

/**
 * A single registry entry. Each tool module is erased to the generic config
 * type so iteration across categories works without conditional types.
 * The per-category functions still carry their own precise signatures — this
 * interface only describes what the registry consumer needs.
 */
export interface ToolModule {
    category: ToolCategory;
    prepare?(
        config: ToolConfig[ToolCategory],
        runtime?: OfficialMcpRuntime,
    ): Promise<OfficialMcpDiscoverySnapshot | undefined>;
    listTools(config: ToolConfig[ToolCategory], runtime?: OfficialMcpRuntime): ToolDescriptor[];
    callTool(
        client: SiYuanClient,
        args: Record<string, unknown> | undefined,
        config: ToolConfig[ToolCategory],
        permMgr: PermissionManager,
        runtime?: OfficialMcpRuntime,
    ): Promise<ToolResult>;
}

// The cast at each entry is a controlled widening from the precise per-category
// config type to the erased union. It is safe because we look up by category
// at runtime and always pass the matching config slice back in.
export const TOOL_REGISTRY: Record<ToolCategory, ToolModule> = {
    fs: { category: 'fs', listTools: listFsTools as ToolModule['listTools'], callTool: callFsTool as ToolModule['callTool'] },
    notebook: { category: 'notebook', listTools: listNotebookTools as ToolModule['listTools'], callTool: callNotebookTool as ToolModule['callTool'] },
    document: { category: 'document', listTools: listDocumentTools as ToolModule['listTools'], callTool: callDocumentTool as ToolModule['callTool'] },
    block: { category: 'block', listTools: listBlockTools as ToolModule['listTools'], callTool: callBlockTool as ToolModule['callTool'] },
    av: { category: 'av', listTools: listAvTools as ToolModule['listTools'], callTool: callAvTool as ToolModule['callTool'] },
    file: { category: 'file', listTools: listFileTools as ToolModule['listTools'], callTool: callFileTool as ToolModule['callTool'] },
    project: { category: 'project', listTools: listProjectTools as ToolModule['listTools'], callTool: callProjectTool as ToolModule['callTool'] },
    search: { category: 'search', listTools: listSearchTools as ToolModule['listTools'], callTool: callSearchTool as ToolModule['callTool'] },
    literature: { category: 'literature', listTools: listLiteratureTools as ToolModule['listTools'], callTool: callLiteratureTool as ToolModule['callTool'] },
    tag: { category: 'tag', listTools: listTagTools as ToolModule['listTools'], callTool: callTagTool as ToolModule['callTool'] },
    timeline: { category: 'timeline', listTools: listTimelineTools as ToolModule['listTools'], callTool: callTimelineTool as ToolModule['callTool'] },
    system: { category: 'system', listTools: listSystemTools as ToolModule['listTools'], callTool: callSystemTool as ToolModule['callTool'] },
    extension: {
        category: 'extension',
        prepare: prepareExtensionTools as ToolModule['prepare'],
        listTools: listExtensionTools as ToolModule['listTools'],
        callTool: callExtensionTool as ToolModule['callTool'],
    },
    provenance: { category: 'provenance', listTools: listProvenanceTools as ToolModule['listTools'], callTool: callProvenanceTool as ToolModule['callTool'] },
};

export const USER_RULES_TOOL_DESCRIPTION_REMINDER = `Active user custom rules apply. Read fs(action="read", path="${USER_RULES_VIRTUAL_PATH}") or siyuan://help/user-rules before choosing actions.`;
export const AGENT_MEMORY_TOOL_DESCRIPTION_REMINDER = `For SiYuan workspace-aware tasks, first read the virtual memory file with fs(action="read", path="${AGENT_MEMORY_VIRTUAL_PATH}").`;

export function resolveCategory(name: string): ToolCategory | null {
    return TOOL_CATEGORIES.includes(name as ToolCategory) ? (name as ToolCategory) : null;
}

export async function prepareTool(
    category: ToolCategory,
    config: ToolConfig,
    runtime?: OfficialMcpRuntime,
): Promise<OfficialMcpDiscoverySnapshot | undefined> {
    return TOOL_REGISTRY[category].prepare?.(config[category], runtime);
}

export async function prepareAllTools(
    config: ToolConfig,
    runtime?: OfficialMcpRuntime,
): Promise<void> {
    await Promise.all(
        TOOL_CATEGORIES.map((category) => prepareTool(category, config, runtime)),
    );
}

export function listAllTools(config: ToolConfig, runtime?: OfficialMcpRuntime): ToolDescriptor[] {
    const tools = TOOL_CATEGORIES.flatMap((cat) => {
        const enabledDangerousAction = Object.entries(config[cat].actions)
            .some(([action, enabled]) => enabled && isDangerousAction(cat, action));
        return listConfiguredToolsForCategory(cat, config, runtime).map((tool) => ({
            ...tool,
            title: tool.title ?? TOOL_TITLES[cat],
            outputSchema: tool.outputSchema ?? { ...GENERIC_TOOL_OUTPUT_SCHEMA },
            annotations: tool.annotations ?? {
                title: tool.title ?? TOOL_TITLES[cat],
                // Aggregated tools generally mix reads and writes. False is
                // deliberately conservative; action-level semantics remain
                // documented in the discriminated input schema and help.
                readOnlyHint: cat === 'literature' || (cat === 'project'
                    && config.project.actions.record_review !== true
                    && config.project.actions.compile_milestone !== true
                    && config.project.actions.sync_mindmap !== true
                    && config.project.actions.advance_projection !== true
                    && config.project.actions.archive_progress !== true),
                destructiveHint: enabledDangerousAction,
                idempotentHint: false,
                openWorldHint: true,
            },
        }));
    });

    return tools.map((tool) => ({
        ...tool,
        description: [
            tool.description,
            AGENT_MEMORY_TOOL_DESCRIPTION_REMINDER,
            config.userRulesText.trim() ? USER_RULES_TOOL_DESCRIPTION_REMINDER : '',
        ].filter(Boolean).join('\n\n'),
    }));
}

export function listConfiguredToolsForCategory(
    category: ToolCategory,
    config: ToolConfig,
    runtime?: OfficialMcpRuntime,
): ToolDescriptor[] {
    const descriptors = TOOL_REGISTRY[category].listTools(config[category], runtime);
    return descriptors.map((descriptor) => {
        const tool = config.writeSafety.strictMode ? decorateStrictWriteSchema(category, descriptor) : descriptor;
        const properties = tool.inputSchema.properties as Record<string, unknown> | undefined;
        tool.inputSchema.properties = { ...properties, maxBytes: RESPONSE_BUDGET_PROPERTY };
        return tool;
    });
}

/** 聚合入口允许各客户端读取通用字段表，调用时按实际动作拒绝多余的字段。 */
export function assertConfiguredToolArgumentFields(
    category: ToolCategory,
    action: string,
    args: Record<string, unknown>,
    inputSchema: Record<string, unknown> | undefined,
): boolean {
    if (category === 'extension' || !inputSchema) return false;
    const canonicalAction = normalizeActionAlias(category, action);
    const branches = inputSchema[ACTION_SCHEMA_BRANCHES_KEY] as Array<Record<string, any>> | undefined;
    const properties = branches?.find(branch => branch.properties?.action?.const === canonicalAction)?.properties;
    if (!properties) return false;
    const normalized = normalizeToolArguments(category, args);
    const allowed = new Set(Object.keys(properties));
    if ((category === 'fs' && canonicalAction === 'read') || (category === 'document' && canonicalAction === 'get_doc')) {
        // 已废弃的分页参数继续交给动作给出迁移提示。
        allowed.add('page');
        allowed.add('pageSize');
    }
    const policy = getActionSafetyPolicy(category, canonicalAction, normalized);
    if (policy.mode === 'mutation') {
        allowed.add('validateOnly');
        allowed.add('requestId');
        if (policy.precondition !== 'none') allowed.add(PRECONDITION_FIELD[policy.precondition]);
        if (policy.precondition === 'state') allowed.add('expectedHash');
    }
    const unexpected = Object.keys(normalized).filter(key => !allowed.has(key));
    if (unexpected.length > 0) {
        throw new ZodError([{ code: 'unrecognized_keys', keys: unexpected, path: [], message: '动作收到未声明的参数。' }]);
    }
    return true;
}

function decorateStrictWriteSchema(category: ToolCategory, descriptor: ToolDescriptor): ToolDescriptor {
    const inputSchema = { ...descriptor.inputSchema } as Record<string, any>;
    const properties = { ...(inputSchema.properties ?? {}) };
    properties.requestId = {
        type: 'string',
        pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-7[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$',
        description: 'Fresh UUIDv7. Normally copy issuedRequestId from validateOnly; required when executing any strict write.',
    };
    properties.validateOnly = {
        type: 'boolean',
        description: 'Protocol check only; never writes. 仅 ready 返回提交凭据，blocked 或 no_change 应停止。 Guarded mutations also return a temporary hash credential; request-id-only additive mutations do not.',
    };
    for (const field of Object.values(PRECONDITION_FIELD)) {
        properties[field] = {
            type: 'string',
            pattern: SIGNED_LEASE.source,
            description: '原样回传本次预检签发的凭据，与 issuedRequestId 配套使用。',
        };
    }
    properties.expectedHash = {
        type: 'string',
        pattern: SIGNED_LEASE.source,
        description: 'Alias of expectedStateHash for content-oriented strict writes.',
    };
    inputSchema.properties = properties;

    const originalBranches = descriptor.inputSchema[ACTION_SCHEMA_BRANCHES_KEY] as Array<Record<string, any>> | undefined;
    if (originalBranches) {
        const branches = originalBranches.map((branch) => {
            const action = branch?.properties?.action?.const;
            if (typeof action !== 'string' || action === 'help') return branch;
            const policy = getActionSafetyPolicy(category, action);
            if (policy.mode !== 'mutation') return branch;
            const branchProperties: Record<string, unknown> = {
                ...(branch.properties ?? {}),
                requestId: properties.requestId,
                validateOnly: properties.validateOnly,
            };
            if (policy.precondition !== 'none') {
                const field = PRECONDITION_FIELD[policy.precondition];
                branchProperties[field] = properties[field];
                if (field === 'expectedStateHash') branchProperties.expectedHash = properties.expectedHash;
            }
            return { ...branch, properties: branchProperties };
        });
        Object.defineProperty(inputSchema, ACTION_SCHEMA_BRANCHES_KEY, {
            value: branches,
            enumerable: false,
        });
    }

    return {
        ...descriptor,
        description: `${descriptor.description ?? ''}\n\nStrict safe writes are enabled. Guarded mutations require validateOnly=true followed by one execution with a fresh requestId and the returned credential. Additive request-id-only mutations expose no expected-hash field and execute once with only a fresh requestId; validateOnly is optional and returns no credential.`,
        inputSchema,
    };
}
