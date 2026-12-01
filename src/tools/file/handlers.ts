import type { FileAction } from '../../core/config';
import type { SiYuanClient } from '../../api/client';
import type { PermissionManager } from '../../core/permissions';
import { VERIFIED_WRITE_STATE_HASH } from '../../core/write-safety-hash';
import {
    FileIdentifyProjectSchema,
    FileListProjectSourcesSchema,
    FileReadProjectSourceSchema,
    FileRegisterProjectSourceSchema,
    FileResolveProjectSourceSchema,
    FileScanProjectManifestSchema,
} from '../../core/types';
import type { ToolActionHandler } from '../internal/define-tool';
import { createJsonResult } from '../internal/shared';
import { ensurePermissionForDocumentId } from '../internal/context';
import { createSemanticError } from '../internal/validation';

export const FILE_TOOL_NAME = 'file';

export function requireProjectSourceAnchorAccess(client: SiYuanClient, permissions: PermissionManager, mode: 'read' | 'write') {
    return async (ids: string[]) => {
        for (const id of ids) {
            if ((await ensurePermissionForDocumentId(client, permissions, id, mode)).denied) {
                throw createSemanticError('permission_denied', '项目中枢或清单所在笔记本不允许本次操作。', 'access_denied');
            }
        }
    };
}

const handleRegisterProjectSource: ToolActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = FileRegisterProjectSourceSchema.parse(rawArgs);
    const { registerProjectSource } = await import('../../core/project-sources');
    const verifiedStateHash = (rawArgs as { [VERIFIED_WRITE_STATE_HASH]?: string })[VERIFIED_WRITE_STATE_HASH];
    return createJsonResult(await registerProjectSource(client, parsed, {
        verifiedStateHash, authorizeAnchors: requireProjectSourceAnchorAccess(client, permMgr, 'write'),
    }));
};

const handleIdentifyProject: ToolActionHandler = async ({ client, rawArgs }) => {
    const parsed = FileIdentifyProjectSchema.parse(rawArgs);
    const { identifyProjectSource } = await import('../../core/project-sources');
    return createJsonResult(await identifyProjectSource(client, parsed));
};

const handleScanProjectManifest: ToolActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = FileScanProjectManifestSchema.parse(rawArgs);
    const { scanProjectManifest } = await import('../../core/project-sources');
    const verifiedStateHash = (rawArgs as { [VERIFIED_WRITE_STATE_HASH]?: string })[VERIFIED_WRITE_STATE_HASH];
    return createJsonResult(await scanProjectManifest(client, parsed, {
        verifiedStateHash, authorizeAnchors: requireProjectSourceAnchorAccess(client, permMgr, 'write'),
    }));
};

const handleResolveProjectSource: ToolActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = FileResolveProjectSourceSchema.parse(rawArgs);
    const { resolveProjectSource } = await import('../../core/project-sources');
    return createJsonResult(await resolveProjectSource(client, parsed, {
        authorizeAnchors: requireProjectSourceAnchorAccess(client, permMgr, 'read'),
    }));
};

const handleReadProjectSource: ToolActionHandler = async ({ client, permMgr, rawArgs }) => {
    const parsed = FileReadProjectSourceSchema.parse(rawArgs);
    const { readProjectSource } = await import('../../core/project-sources');
    return createJsonResult(await readProjectSource(client, parsed, {
        authorizeAnchors: requireProjectSourceAnchorAccess(client, permMgr, 'read'),
    }));
};

const handleListProjectSources: ToolActionHandler = async ({ client, rawArgs }) => {
    const parsed = FileListProjectSourcesSchema.parse(rawArgs);
    const { listProjectSources } = await import('../../core/project-sources');
    return createJsonResult(await listProjectSources(client, parsed));
};

export const FILE_ACTION_HANDLERS: Record<FileAction, ToolActionHandler> = {
    register_project_source: handleRegisterProjectSource,
    identify_project: handleIdentifyProject,
    scan_project_manifest: handleScanProjectManifest,
    resolve_project_source: handleResolveProjectSource,
    read_project_source: handleReadProjectSource,
    list_project_sources: handleListProjectSources,
};
