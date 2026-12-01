import { acceptedContent, inputRequired, ProtocolError, ProtocolErrorCode, Server, type CallToolResult, type Tool } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { getSupportedElicitationModes } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { startHttpMcpServer, type TlsOptions } from './http-transport';
import { buildServerInstructions } from './server-instructions';
import { normalizeActionAlias } from './action-aliases';

import { SiYuanClient } from '../api/client';
import {
    buildDefaultToolConfig,
    getNativeExtensionActionPolicy,
    isAllowlistedNativeExtensionRead,
    isDangerousAction,
    loadToolConfigFromApiFileWithStatus,
    type ToolCategory,
    type ToolConfig,
    type ToolConfigLoadResult,
} from './config';
import { WriteSafetyCoordinator } from './write-safety-coordinator';
import { getActionSafetyPolicy } from './write-safety-policy';
import { softenRecoverableToolError } from './soft-error';
import { callCliWriteCoordinator } from '../cli/write-coordinator';
import type { CliWriteCoordinatorSettings } from '../cli/runtime';
import { normalizeToolJsonText } from '../tools/internal/json-serialization';
import { noopSchemaValidator } from './noops/noop-schema-validator';
import { OfficialMcpBridge, type OfficialMcpRuntime } from './official-mcp-bridge';

import { PermissionManager } from './permissions';
import {
    callTimelineAppTool,
    compactMcpAppToolResult,
    decorateToolsWithMcpApps,
    listMcpAppResources,
    MCP_APPS_EXTENSION_ID,
    MCP_APP_MIME_TYPE,
    readMcpAppResource,
    supportsMcpApps,
    TIMELINE_APP_ACTION_TOOL_NAME,
    TIMELINE_APP_TOOL_NAME,
} from './mcp-apps';
import { listHelpResources, listHelpResourceTemplates, readHelpResource } from './resources';
import { assertConfiguredToolArgumentFields, GENERIC_TOOL_OUTPUT_SCHEMA, listAllTools, listConfiguredToolsForCategory, prepareAllTools, resolveCategory, TOOL_REGISTRY } from './tool-registry';
import { createErrorResult, createJsonResult } from '../tools/internal/shared';
import { checkProjectSourceApproval, createDesktopProjectSourceApproval, isProjectSourceApprovalAction, type ProjectSourceApprovalQueue } from './project-source-approval';
import { runToolCall } from './tool-lifecycle';
import { applyResponseBudget, readResponseBudget } from './response-budget';
import { getMcpPrompt, getSepSkill, listMcpPrompts, listSepSkillResources, listSepSkills, readSepSkillResource } from './skills';

export { buildServerInstructions } from './server-instructions';

export function getMcpServerHelpText(): string {
    return [
        'SiYuan MCP Sisyphus server',
        '',
        'Usage:',
        '  node mcp-server.cjs                  Start MCP over stdio (default)',
        '  node mcp-server.cjs --http           Start MCP over HTTP/SSE',
        '  SIYUAN_MCP_TRANSPORT=http node mcp-server.cjs',
        '',
        'SiYuan API environment:',
        '  SIYUAN_API_URL=http://127.0.0.1:6806  SiYuan API base URL',
        '  SIYUAN_TOKEN=...                      SiYuan API token',
        '',
        'HTTP MCP environment:',
        '  SIYUAN_MCP_HOST=127.0.0.1             Bind host, default 127.0.0.1',
        '  SIYUAN_MCP_PORT=36806                 Bind port, default 36806',
        '  SIYUAN_MCP_PATH=/mcp                  HTTP MCP path, default /mcp',
        '  SIYUAN_MCP_TOKEN=...                  Bearer token for MCP HTTP clients',
        '  SIYUAN_MCP_ALLOWED_ORIGINS=host,...   Browser Origin hostname allowlist',
        '  SIYUAN_MCP_SKILLS_EXTENSION=false    Disable draft SEP-2640 Skills extension (enabled by default)',
        '  SIYUAN_MCP_PRETTY_JSON=1             Pretty-print model-facing JSON for local debugging',
        '',
        'TLS environment:',
        '  SIYUAN_MCP_TLS_CERT=/path/cert.pem',
        '  SIYUAN_MCP_TLS_KEY=/path/key.pem',
        '  SIYUAN_MCP_TLS_CA=/path/ca.pem        Optional client CA',
        '',
        'Examples:',
        '  node mcp-server.cjs',
        '  SIYUAN_TOKEN=xxx node mcp-server.cjs',
        '  SIYUAN_MCP_TOKEN=secret node mcp-server.cjs --http',
        '  SIYUAN_MCP_HOST=127.0.0.1 SIYUAN_MCP_PORT=36806 node mcp-server.cjs --http',
        '',
    ].join('\n');
}

async function tryReadConfigFromAPI(client: SiYuanClient): Promise<ToolConfig | null> {
    const result = await loadToolConfigFromApiFileWithStatus(client);
    return result.ok && result.rawLength !== 0 ? result.config : null;
}

async function initSiYuanClient(): Promise<SiYuanClient> {
    const client = new SiYuanClient();

    const envToken = process.env.SIYUAN_TOKEN;
    if (envToken) {
        client.setToken(envToken);
    }

    return client;
}

function createFastClient(): SiYuanClient {
    const client = new SiYuanClient({ timeout: 3000 });
    const envToken = process.env.SIYUAN_TOKEN;
    if (envToken) {
        client.setToken(envToken);
    }
    return client;
}

function createInstructionClient(): SiYuanClient {
    const client = new SiYuanClient({ timeout: 10000 });
    const envToken = process.env.SIYUAN_TOKEN;
    if (envToken) {
        client.setToken(envToken);
    }
    return client;
}

const HTTP_SETTINGS_API_PATH = '/data/storage/petal/siyuan-plugins-mcp-sisyphus/mcpHttpSettings';

async function loadRemoteWriteCoordinatorSettings(client: SiYuanClient): Promise<CliWriteCoordinatorSettings | undefined> {
    try {
        const raw = JSON.parse(await client.readFile(HTTP_SETTINGS_API_PATH)) as Record<string, unknown>;
        if (raw.enabled === false) return undefined;
        const hostValue = typeof raw.host === 'string' ? raw.host : '127.0.0.1';
        const host = hostValue === '0.0.0.0' || hostValue === '::' ? '127.0.0.1' : hostValue;
        const port = typeof raw.port === 'number' ? raw.port : 36806;
        const scheme = raw.tlsEnabled === true ? 'https' : 'http';
        const token = raw.authEnabled === true && typeof raw.token === 'string' ? raw.token : undefined;
        return { url: `${scheme}://${host}:${port}/mcp`, token };
    } catch {
        return undefined;
    }
}

export interface CreateSiYuanServerOptions {
    officialMcpFetch?: typeof fetch;
    runtime?: SiYuanServerRuntime;
    transportMode?: 'http' | 'stdio';
    projectSourceApproval?: ProjectSourceApprovalQueue;
}

export interface SiYuanServerRuntime {
    client: SiYuanClient;
    fastClient: SiYuanClient;
    instructionClient: SiYuanClient;
    initialConfigLoad: ToolConfigLoadResult;
    officialMcpBridge: OfficialMcpBridge;
    permMgr: PermissionManager;
    writeSafetyCoordinator: WriteSafetyCoordinator;
    getToolConfig(): Promise<ToolConfig>;
    close(): Promise<void>;
}

export async function createSiYuanServerRuntime(
    options: Pick<CreateSiYuanServerOptions, 'officialMcpFetch'> = {},
): Promise<SiYuanServerRuntime> {
    const client = await initSiYuanClient();
    const fastClient = createFastClient();
    const instructionClient = createInstructionClient();

    async function getToolConfig(): Promise<ToolConfig> {
        try {
            const config = await tryReadConfigFromAPI(fastClient);
            if (config) return config;
        } catch {
            // SiYuan unreachable — fall back to defaults below.
        }
        return buildDefaultToolConfig();
    }

    const initialConfigLoad: ToolConfigLoadResult = await loadToolConfigFromApiFileWithStatus(instructionClient);
    const officialMcpBridge = new OfficialMcpBridge(client, { fetch: options.officialMcpFetch });
    const permMgr = new PermissionManager(fastClient);
    const writeSafetyCoordinator = new WriteSafetyCoordinator(client);
    try {
        await permMgr.load();
    } catch {
        // SiYuan offline — permissions default to rwd (no restrictions).
    }

    return {
        client,
        fastClient,
        instructionClient,
        initialConfigLoad,
        officialMcpBridge,
        permMgr,
        writeSafetyCoordinator,
        getToolConfig,
        close: () => officialMcpBridge.close(),
    };
}

export async function createSiYuanServer(options: CreateSiYuanServerOptions = {}): Promise<Server> {
    const ownsRuntime = !options.runtime;
    const runtime = options.runtime ?? await createSiYuanServerRuntime(options);
    const {
        client,
        initialConfigLoad,
        officialMcpBridge,
        permMgr,
        writeSafetyCoordinator,
        getToolConfig,
    } = runtime;
    const initialConfig = initialConfigLoad.config;
    const skillsExtensionSetting = process.env.SIYUAN_MCP_SKILLS_EXTENSION?.trim().toLowerCase();
    const skillsExtensionEnabled = skillsExtensionSetting === undefined
        || skillsExtensionSetting === ''
        || ['1', 'true', 'yes', 'on'].includes(skillsExtensionSetting);
    const server = new Server(
        { name: 'siyuan-mcp', version: '2.0.0' },
        {
            capabilities: {
                tools: { listChanged: true },
                resources: {},
                prompts: {},
                extensions: {
                    [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] },
                    ...(skillsExtensionEnabled ? {
                        'io.modelcontextprotocol/skills': { directoryRead: false },
                    } : {}),
                },
            },
            instructions: buildServerInstructions({
                userRulesText: initialConfig.userRulesText,
                agentSiyuanMemoryText: initialConfig.agentSiyuanMemoryText,
                agentSiyuanMemoryUpdatedAt: initialConfig.agentSiyuanMemoryUpdatedAt,
                agentSiyuanMemoryConfigSource: initialConfigLoad.source,
                agentSiyuanMemoryConfigOk: initialConfigLoad.ok,
                agentSiyuanMemoryConfigError: initialConfigLoad.errorMessage,
                softRecoverableErrors: initialConfig.errorReporting.softRecoverableErrors,
            }).trim(),
            jsonSchemaValidator: noopSchemaValidator,
        },
    );
    const officialMcpRuntime: OfficialMcpRuntime = {
        bridge: officialMcpBridge,
        notifyToolListChanged: () => server.sendToolListChanged(),
        discoveryMode: 'background',
    };
    if (ownsRuntime) {
        server.onclose = () => {
            void runtime.close();
        };
    }

    server.setRequestHandler('tools/list', async (_request, ctx) => {
        const config = await getToolConfig();
        await prepareAllTools(config, officialMcpRuntime);
        // buildAggregatedTool always emits an object-root JSON Schema. Its
        // internal schema helpers intentionally retain Record<string, unknown>
        // so action-specific extensions remain visible to the CLI as well.
        const clientCapabilities = (
            ctx.mcpReq.envelope as { clientCapabilities?: Parameters<typeof supportsMcpApps>[0] } | undefined
        )?.clientCapabilities ?? server.getClientCapabilities();
        const tools = decorateToolsWithMcpApps(
            listAllTools(config, officialMcpRuntime),
            supportsMcpApps(clientCapabilities),
            config.mcpApps,
        );
        return { tools: tools as Tool[] };
    });

    server.setRequestHandler('resources/list', async () => {
        const config = await getToolConfig();
        return {
            resources: [
                ...listMcpAppResources(config.mcpApps),
                ...listHelpResources(),
                ...(skillsExtensionEnabled ? listSepSkillResources() : []),
            ],
        };
    });

    server.setRequestHandler('resources/templates/list', async () => {
        return { resourceTemplates: listHelpResourceTemplates() };
    });

    server.setRequestHandler('resources/read', async (request) => {
        const config = await getToolConfig();
        const resource = readMcpAppResource(request.params.uri, config.mcpApps)
            ?? readHelpResource(request.params.uri, config.userRulesText)
            ?? (skillsExtensionEnabled ? readSepSkillResource(request.params.uri) : undefined);
        if (!resource) {
            throw new ProtocolError(ProtocolErrorCode.InvalidRequest, `Unknown resource: ${request.params.uri}`);
        }
        return { contents: [resource] };
    });

    server.setRequestHandler('prompts/list', async () => {
        return { prompts: listMcpPrompts() };
    });

    server.setRequestHandler('prompts/get', async (request) => {
        const prompt = getMcpPrompt(request.params.name, request.params.arguments?.task);
        if (!prompt) {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown prompt: ${request.params.name}`);
        }
        return prompt;
    });

    if (skillsExtensionEnabled) {
        server.setRequestHandler(
            'skills/list',
            { params: z.object({ cursor: z.string().optional() }) },
            async () => ({
                skills: listSepSkills(),
                ttlMs: 300_000,
                cacheScope: 'public',
            }),
        );
        server.setRequestHandler(
            'skills/get',
            { params: z.object({ uri: z.string().min(1) }) },
            async ({ uri }) => {
                const skill = getSepSkill(uri);
                if (!skill) {
                    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown skill URI: ${uri}`);
                }
                return { skill };
            },
        );
    }

    server.setRequestHandler('tools/call', async (request, ctx) => {
        const { name, arguments: submittedArgs } = request.params;
        const { maxBytes: budgetInput, ...toolArgs } = submittedArgs ?? {};
        const args = submittedArgs ? toolArgs : undefined;
        const requestedAction = typeof args?.action === 'string' ? args.action : 'unknown';
        const clientCapabilities = (
            ctx.mcpReq.envelope as { clientCapabilities?: Parameters<typeof supportsMcpApps>[0] } | undefined
        )?.clientCapabilities ?? server.getClientCapabilities();
        const appsEnabled = supportsMcpApps(clientCapabilities);
        const supportsFormConfirmation = Boolean(ctx.mcpReq.envelope)
            && getSupportedElicitationModes(clientCapabilities?.elicitation).supportsFormMode;
        const appToolNames = new Set([
            TIMELINE_APP_TOOL_NAME,
            TIMELINE_APP_ACTION_TOOL_NAME,
        ]);
        if (appToolNames.has(name) && !appsEnabled) {
            return {
                content: [{ type: 'text' as const, text: `Unknown tool: ${name}` }],
                isError: true,
            };
        }
        if (name === TIMELINE_APP_TOOL_NAME) {
            const config = await getToolConfig();
            if (!config.mcpApps.timeline.enabled) {
                return {
                    content: [{ type: 'text' as const, text: `Tool "${name}" is disabled.` }],
                    isError: true,
                };
            }
            try {
                const result = await callTimelineAppTool(client, permMgr, submittedArgs, config.mcpApps.timeline);
                return server.projectCallToolResult(result, GENERIC_TOOL_OUTPUT_SCHEMA);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                return server.projectCallToolResult(withStructuredContent({
                    content: [{ type: 'text' as const, text: JSON.stringify({
                        action: TIMELINE_APP_TOOL_NAME,
                        error: { message },
                    }, null, 2) }],
                    isError: true,
                }), GENERIC_TOOL_OUTPUT_SCHEMA);
            }
        }
        const appActionCategory = name === TIMELINE_APP_ACTION_TOOL_NAME ? 'timeline' : undefined;
        const category = appActionCategory ?? resolveCategory(name);
        if (!category) {
            return {
                content: [{ type: 'text' as const, text: `Unknown tool: ${name}` }],
                isError: true,
            };
        }
        const action = normalizeActionAlias(category, requestedAction);
        let maxBytes: number | undefined;
        try {
            maxBytes = readResponseBudget(budgetInput);
        } catch (error) {
            return server.projectCallToolResult(withStructuredContent(createErrorResult(error, {
                tool: name, action, rawArgs: submittedArgs,
            })), GENERIC_TOOL_OUTPUT_SCHEMA);
        }

        const config = await getToolConfig();
        const appActionConfig = name === TIMELINE_APP_ACTION_TOOL_NAME ? config.mcpApps.timeline : undefined;
        if (appActionConfig ? !appActionConfig.enabled : !config[category].enabled) {
            return {
                content: [{ type: 'text' as const, text: `Tool "${name}" is disabled.` }],
                isError: true,
            };
        }

        const module = TOOL_REGISTRY[category];
        const actionEnabled = appActionConfig
            ? (appActionConfig.actions as Record<string, boolean>)[action] === true
            : category === 'extension'
                ? true
                : (config[category].actions as Record<string, boolean>)[action] === true;
        let validatesFields = false;
        if (category !== 'extension' && !appActionConfig && (actionEnabled || action === 'help') && args) {
            try {
                const inputSchema = listConfiguredToolsForCategory(category, config, officialMcpRuntime)[0]?.inputSchema;
                validatesFields = assertConfiguredToolArgumentFields(category, action, args, inputSchema);
            } catch (error) {
                return server.projectCallToolResult(withStructuredContent(createErrorResult(error, {
                    tool: name, action, rawArgs: args, hint: '核对本动作的参数清单。若客户端缓存了旧工具定义，请刷新连接。',
                })), GENERIC_TOOL_OUTPUT_SCHEMA);
            }
        }
        const extensionTool = category === 'extension'
            ? officialMcpBridge.getTools().find((tool) => tool.name === action)
            : undefined;
        const forwardedExtensionArgs = args?.arguments !== null
            && typeof args?.arguments === 'object'
            && !Array.isArray(args.arguments)
            ? args.arguments as Record<string, unknown>
            : {};
        const extensionInvocationReadOnly = extensionTool?.source === 'native'
            ? isAllowlistedNativeExtensionRead(action, forwardedExtensionArgs)
                && (getNativeExtensionActionPolicy(action) !== null || extensionTool.readOnlyHint === true)
            : extensionTool?.readOnlyHint === true;
        const requiresConfirmation = actionEnabled && args?.validateOnly !== true && (
            isDangerousAction(category as ToolCategory, action)
            || (category === 'extension' && action !== 'list' && action !== 'help' && !extensionInvocationReadOnly)
        );

        const policy = getActionSafetyPolicy(category, action, args ?? {});
        const transportMode = options.transportMode ?? parseTransportMode();
        const projectSourceAction = isProjectSourceApprovalAction(category, action);
        const routeToRemoteCoordinator = policy.mode === 'mutation' && transportMode !== 'http'
            && (config.writeSafety.strictMode || projectSourceAction);
        const desktopConfirmation = requiresConfirmation && projectSourceAction && !routeToRemoteCoordinator
            && (Boolean(options.projectSourceApproval) || !supportsFormConfirmation)
            ? () => checkProjectSourceApproval(config.writeSafety.strictMode ? options.projectSourceApproval : undefined, action, args ?? {})
            : undefined;

        // 桌面项目源批准由可信父进程处理，独立网关才回退到客户端表单。
        if (requiresConfirmation && ctx.mcpReq.envelope && (!projectSourceAction || !routeToRemoteCoordinator) && !desktopConfirmation) {
            if (!supportsFormConfirmation) {
                return server.projectCallToolResult(withStructuredContent({
                    ...createJsonResult({
                        success: false, writeAttempted: false, writeExecuted: false,
                        error: { code: 'confirmation_unavailable', message: '当前客户端未声明表单确认能力，未执行此高风险操作。' },
                    }), isError: true,
                }), GENERIC_TOOL_OUTPUT_SCHEMA);
            }
            const confirmationKey = 'dangerous-action-confirmation';
            const hasResponse = Object.prototype.hasOwnProperty.call(
                ctx.mcpReq.inputResponses ?? {},
                confirmationKey,
            );
            const confirmation = acceptedContent<{ confirm?: boolean }>(
                ctx.mcpReq.inputResponses,
                confirmationKey,
            );

            if (!hasResponse) {
                const argumentPreview = JSON.stringify(args ?? {});
                return inputRequired({
                    inputRequests: {
                        [confirmationKey]: inputRequired.elicit({
                            message: [
                                `Confirm high-risk SiYuan action ${name}(action="${action}").`,
                                `Arguments: ${argumentPreview.length > 1800 ? `${argumentPreview.slice(0, 1800)}…` : argumentPreview}`,
                                'The operation has not run yet.',
                            ].join('\n'),
                            requestedSchema: {
                                type: 'object',
                                properties: {
                                    confirm: {
                                        type: 'boolean',
                                        title: 'Confirm execution',
                                        description: 'Set true only after the user explicitly approves this exact action.',
                                    },
                                },
                                required: ['confirm'],
                                additionalProperties: false,
                            },
                        }),
                    },
                });
            }

            if (confirmation?.confirm !== true) {
                const declined = {
                    content: [{
                        type: 'text' as const,
                        text: JSON.stringify({
                            success: false,
                            cancelled: true,
                            message: `High-risk action ${name}(action="${action}") was not executed because confirmation was declined or cancelled.`,
                        }, null, 2),
                    }],
                    isError: true,
                };
                return server.projectCallToolResult(
                    withStructuredContent(declined),
                    GENERIC_TOOL_OUTPUT_SCHEMA,
                );
            }
        }

        const result = await runToolCall(
            {
                client,
                category,
                name,
                action,
                args,
                requestText: category === 'extension'
                    ? JSON.stringify({ name, action })
                    : JSON.stringify({ name, arguments: args ?? {} }),
                slimResponses: config.debug.slimResponses,
            },
            async () => {
                if (routeToRemoteCoordinator) {
                    return callCliWriteCoordinator(
                        await loadRemoteWriteCoordinatorSettings(client),
                        name,
                        args ?? {},
                    );
                }
                return writeSafetyCoordinator.run({
                    client,
                    permMgr,
                    category,
                    action,
                    args: args ?? {},
                    strictMode: config.writeSafety.strictMode,
                    confirmBeforeWrite: desktopConfirmation,
                    execute: (safeArgs) => appActionConfig
                        ? module.callTool(client, safeArgs, appActionConfig, permMgr, officialMcpRuntime)
                        : module.callTool(client, safeArgs, config[category], permMgr, officialMcpRuntime),
                });
            },
        );
        // The low-level v2 Server leaves cross-era result projection to the
        // handler. Our tools currently have text-only output and no advertised
        // outputSchema, but projecting here keeps modern and legacy shapes in
        // sync when structured output is introduced later.
        const projectedResult = withStructuredContent(result);
        if (category === 'system' && (action === 'bootstrap' && !args?.playbook || action === 'audit_environment') && !result.isError) {
            const projectSourceConfirmation = {
                clientForm: supportsFormConfirmation,
                route: transportMode !== 'http' ? 'gateway'
                    : options.projectSourceApproval ? (config.writeSafety.strictMode ? 'siyuan_desktop' : 'unavailable')
                    : supportsFormConfirmation ? 'client_form' : 'unavailable',
            };
            projectedResult.structuredContent = { ...projectedResult.structuredContent as Record<string, unknown>, projectSourceConfirmation };
            projectedResult.content = [{ type: 'text', text: JSON.stringify(projectedResult.structuredContent) }];
        }
        if (validatesFields && args && projectedResult.structuredContent && typeof projectedResult.structuredContent === 'object') {
            // 回显收到的参数名。客户端可据此察觉发出前被剥离的字段，无需返回原值。
            const receivedParams = Object.keys(submittedArgs ?? {}).sort();
            projectedResult.structuredContent = { ...projectedResult.structuredContent, receivedParams };
            projectedResult.content = projectedResult.content.map((item) => {
                if (item.type !== 'text' || !item.text.trimStart().startsWith('{')) return item;
                try { return { ...item, text: JSON.stringify({ ...JSON.parse(item.text), receivedParams }) }; }
                catch { return item; }
            });
        }
        // Softening happens only here, at the outermost response boundary, so
        // the write-safety coordinator and the MCP App bridge keep branching on
        // the untouched `isError` flag produced by the handlers.
        const boundaryResult = softenRecoverableToolError(
            compactMcpAppToolResult(name, action, projectedResult, appsEnabled, config.mcpApps),
            config.errorReporting.softRecoverableErrors,
        );
        const serializedResult = category === 'extension'
            ? boundaryResult
            : {
                ...boundaryResult,
                content: boundaryResult.content.map((item) => item.type === 'text'
                    ? { ...item, text: normalizeToolJsonText(item.text) }
                    : item),
            };
        return server.projectCallToolResult(
            applyResponseBudget(serializedResult, maxBytes),
            GENERIC_TOOL_OUTPUT_SCHEMA,
        );
    });

    return server;
}

function withStructuredContent(result: {
    content: Array<{ type: 'text'; text: string }>;
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
}): CallToolResult {
    if (result.structuredContent) return result as CallToolResult;

    const text = result.content.find((item) => item.type === 'text')?.text ?? '';
    let value: unknown = text;
    try {
        value = JSON.parse(text);
    } catch {
        // Preserve non-JSON tool responses under a stable object key.
    }
    const structuredContent = value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : { value };
    return { ...result, structuredContent } as CallToolResult;
}

function parseTransportMode(): 'stdio' | 'http' {
    if (typeof process === 'undefined') return 'stdio';
    if (Array.isArray(process.argv) && process.argv.includes('--http')) return 'http';
    const env = (process.env.SIYUAN_MCP_TRANSPORT ?? '').toLowerCase();
    if (env === 'http') return 'http';
    return 'stdio';
}

export async function startMcpServer() {
    process.on('uncaughtException', (error) => {
        console.error('[MCP] Uncaught exception:', error instanceof Error ? error.message : String(error));
    });

    process.on('unhandledRejection', (reason) => {
        console.error('[MCP] Unhandled rejection:', reason instanceof Error ? reason.message : String(reason));
    });

    const mode = parseTransportMode();

    if (mode === 'http') {
        const portRaw = process.env.SIYUAN_MCP_PORT ?? '36806';
        const port = parseInt(portRaw, 10);
        if (!Number.isFinite(port) || port <= 0 || port > 65535) {
            throw new Error(`[MCP] invalid SIYUAN_MCP_PORT: ${portRaw}`);
        }
        const certFile = process.env.SIYUAN_MCP_TLS_CERT;
        const keyFile = process.env.SIYUAN_MCP_TLS_KEY;
        let tls: TlsOptions | undefined;
        if (certFile && keyFile) {
            tls = {
                certFile,
                keyFile,
                caFile: process.env.SIYUAN_MCP_TLS_CA || undefined,
            };
        } else if (certFile || keyFile) {
            throw new Error('[MCP] HTTPS requires both SIYUAN_MCP_TLS_CERT and SIYUAN_MCP_TLS_KEY to be set.');
        }

        const runtime = await createSiYuanServerRuntime();
        const projectSourceApproval = createDesktopProjectSourceApproval();
        try {
            await startHttpMcpServer({
                host: process.env.SIYUAN_MCP_HOST ?? '127.0.0.1',
                port,
                token: process.env.SIYUAN_MCP_TOKEN || undefined,
                path: process.env.SIYUAN_MCP_PATH || '/mcp',
                allowedOriginHostnames: process.env.SIYUAN_MCP_ALLOWED_ORIGINS
                    ?.split(',')
                    .map((value) => value.trim())
                    .filter(Boolean),
                serverFactory: () => createSiYuanServer({ runtime, transportMode: 'http', projectSourceApproval }),
                dispose: () => runtime.close(),
                tls,
            });
        } catch (error) {
            await runtime.close();
            throw error;
        }
        return;
    }

    serveStdio(() => createSiYuanServer(), {
        legacy: 'serve',
        onerror: (error) => {
            console.error('[MCP][stdio] transport error:', error.message);
        },
    });
}

if (require.main === module) {
    if (process.argv.includes('--help') || process.argv.includes('-h')) {
        process.stdout.write(getMcpServerHelpText());
        process.exit(0);
    }
    startMcpServer().catch((error) => {
        console.error('[MCP] Failed to start server:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    });
}
