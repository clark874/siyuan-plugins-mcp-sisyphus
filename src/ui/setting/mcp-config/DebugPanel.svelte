<script lang="ts">
    import SettingPanel from "../../shared/setting-panel.svelte";
    import { getProjectSourcePolicyStorage, readAllowedWorkspaceRoots, saveAllowedWorkspaceRoots } from "../../../core/project-source-policy";
    import type { ToolConfig } from "../tool-config";
    import type { VersionControlSettings } from "../tool-config-storage";

    export let group: string;
    export let display = false;
    export let config: ToolConfig;
    export let versionControlSettings: VersionControlSettings;
    export let getLabel: (key: string, fallback: string) => string;
    export let onChanged: (event: CustomEvent<ChangeEvent>) => void | Promise<void>;

    interface ChangeEvent { key: string; value: any; }

    const rootPolicyStorage = getProjectSourcePolicyStorage();
    let rootsText = "";
    let rootsStatus = "";
    let rootsError = false;
    if (rootPolicyStorage) {
        try {
            rootsText = readAllowedWorkspaceRoots(rootPolicyStorage).join("\n");
        } catch {
            rootsStatus = "现有白名单无法读取，请重新填写并保存。";
            rootsError = true;
        }
    }

    function saveProjectRoots() {
        try {
            const roots = rootsText.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
            rootsText = saveAllowedWorkspaceRoots(roots, rootPolicyStorage).join("\n");
            rootsStatus = "已保存，下次调用生效。";
            rootsError = false;
        } catch (error) {
            rootsStatus = error instanceof Error ? error.message : "保存失败，请核对目录和本机权限。";
            rootsError = true;
        }
    }

    function buildDebugItems(
        currentConfig: ToolConfig,
        currentVersionControlSettings: VersionControlSettings,
        label: (key: string, fallback: string) => string,
    ): ISettingItem[] {
        return [
            {
                type: "checkbox",
                key: "writeSafety__strictMode",
                value: currentConfig.writeSafety.strictMode,
                title: label("write_safety_strict_title", "Strict Safe Writes"),
                description: label(
                    "write_safety_strict_desc",
                    "Require requestId and a current-state preflight credential for protected mutations, then serialize and read back each write. Turn this off only for legacy write clients.",
                ),
            },
            {
                type: "checkbox",
                key: "errorReporting__softRecoverableErrors",
                value: currentConfig.errorReporting.softRecoverableErrors,
                title: label("error_reporting_soft_title", "Soft Recoverable Errors"),
                description: label(
                    "error_reporting_soft_desc",
                    "Report agent-correctable failures (validation_error, not_found, ambiguous_path, invalid_path, invalid_arguments, action_disabled) without the MCP isError flag, keeping the structured error payload and marking it softened:true. Turn this on for clients that resend their whole tool catalogue after every tool error. Permission denials, backend failures, and write conflicts still report isError.",
                ),
            },
            {
                type: "checkbox",
                key: "versionControl__enabled",
                value: currentVersionControlSettings.enabled,
                title: label("version_control_enabled_title", "Enable Document Snapshots and Diff"),
                description: label("version_control_enabled_desc", "Register the left snapshot dock, right diff dock, command, and editor listeners. Turn this off to remove both docks."),
            },
            {
                type: "checkbox",
                key: "versionControl__recentDocumentsEnabled",
                value: currentVersionControlSettings.recentDocumentsEnabled,
                title: label("recent_documents_enabled_title", "Enable Recently Modified Dock"),
                description: label("recent_documents_enabled_desc", "Register an independent dock that lists documents by their actual modified time."),
            },
            {
                type: "checkbox",
                key: "debug__slimResponses",
                value: currentConfig.debug.slimResponses,
                title: label("debug_slimResponses_title", "Slim Responses"),
                description: label("debug_slimResponses_desc", "Return only the data an agent usually needs. Turn this off to inspect full debug fields, pagination internals, UI refresh metadata, and raw helper metadata."),
            },
            {
                type: "checkbox",
                key: "versionControl__showDebugMeta",
                value: currentVersionControlSettings.showDebugMeta,
                title: label("version_control_show_debug_meta_title", "Timeline Debug Metadata"),
                description: label("version_control_show_debug_meta_desc", "Show document/block IDs and raw diff statuses in the snapshot and diff docks."),
            },
        ];
    }

    $: runtimeItems = buildDebugItems(config, versionControlSettings, getLabel);
</script>

<div class="debug-settings" class:fn__none={!display}>
    <section class="debug-section">
        <div class="debug-section__heading">
            <span class="debug-section__icon" aria-hidden="true">
                <svg viewBox="0 0 24 24">
                    <path d="M9.5 3.5h5v2h-5v-2ZM7 6.5h10v2h2.5v2H17v3h2.5v2H17v1.25A4.25 4.25 0 0 1 12.75 21h-1.5A4.25 4.25 0 0 1 7 16.75V15.5H4.5v-2H7v-3H4.5v-2H7v-2Zm2 2v8.25A2.25 2.25 0 0 0 11.25 19h1.5A2.25 2.25 0 0 0 15 16.75V8.5H9Z"/>
                </svg>
            </span>
            <div>
                <h3>{getLabel("debug_runtime_section", "Safety settings and diagnostics")}</h3>
                <p>{getLabel("debug_runtime_section_desc", "Control strict safe writes, timeline registration, response detail, and developer metadata. Changes are saved immediately.")}</p>
            </div>
        </div>
        <SettingPanel {group} settingItems={runtimeItems} display={true} on:changed={onChanged} />
    </section>

    <form class="debug-section project-roots" on:submit|preventDefault={saveProjectRoots}>
        <label for="sisyphus-project-roots">本机项目根目录白名单</label>
        <p id="sisyphus-project-roots-help">每行填写一个已存在的绝对目录。已连接的代理可在这些目录下登记、扫描和解析项目源的绝对路径。已登记文件的正文读取沿用原有清单与权限。</p>
        {#if rootPolicyStorage}
            <textarea class="b3-text-field" id="sisyphus-project-roots" aria-describedby="sisyphus-project-roots-help" rows="4" bind:value={rootsText}></textarea>
            <div class="project-roots__save">
                <button class="b3-button b3-button--outline" type="submit">保存白名单</button>
                <span class:error={rootsError} role="status">{rootsStatus}</span>
            </div>
        {:else}
            <p>请在运行网关的本机思源桌面端设置。</p>
        {/if}
    </form>
</div>

<style>
    .debug-settings {
        display: flex;
        flex-direction: column;
        gap: var(--mcp-config-section-gap, 16px);
        max-width: var(--mcp-config-content-max-width, 920px);
    }

    .project-roots {
        border: 1px solid var(--b3-border-color);
        border-radius: 8px;
        padding: 14px;
    }

    .project-roots label { font-weight: 600; }
    .project-roots p { margin: 0; color: var(--b3-theme-on-surface-light); }
    .project-roots textarea { resize: vertical; }
    .project-roots__save { display: flex; align-items: center; gap: 10px; }
    .project-roots .error { color: var(--b3-theme-error); }

    .debug-section {
        display: flex;
        flex-direction: column;
        gap: 10px;
    }

    .debug-section__heading {
        align-items: center;
        display: flex;
        gap: 10px;
        padding: 0 3px;
    }

    .debug-section__icon {
        align-items: center;
        background: var(--mcp-config-primary-soft, color-mix(in srgb, var(--b3-theme-primary) 12%, transparent));
        border: 1px solid var(--mcp-config-primary-border, color-mix(in srgb, var(--b3-theme-primary) 26%, transparent));
        border-radius: var(--mcp-config-control-radius, 9px);
        color: var(--b3-theme-primary);
        display: inline-flex;
        flex: 0 0 32px;
        height: 32px;
        justify-content: center;
        width: 32px;
    }

    .debug-section__icon svg {
        fill: currentColor;
        height: 17px;
        width: 17px;
    }

    .debug-section__heading h3 {
        color: var(--mcp-config-title-color, var(--b3-theme-on-background));
        font-size: 13px;
        font-weight: 650;
        line-height: 1.45;
        margin: 0;
    }

    .debug-section__heading p {
        color: var(--mcp-config-caption-color, var(--b3-theme-on-surface-light));
        font-size: 11px;
        line-height: 1.5;
        margin: 2px 0 0;
    }

    .debug-section :global(.config__tab-container) {
        max-width: none;
    }
</style>
