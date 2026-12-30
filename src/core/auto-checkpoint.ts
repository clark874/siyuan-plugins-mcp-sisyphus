import type { SiYuanClient } from '../api/client';
import { listNotebooks } from '../api/notebook';
import { getRepoSnapshotManifest } from '../api/repo';
import { createTimelineNode } from '../shared/timeline-service';
import { resolveDocumentContextById, resolveMoveTargetNotebook } from '../tools/internal/context';
import { resolveFsDestinationTarget, resolveFsScopePath } from '../tools/internal/helpers/fs-path';
import { createGlobalTimelineTagName, GLOBAL_TIMELINE_TAG_PREFIX } from '../ui/version-control/timeline';
import type { ToolCategory } from './config';
import type { PermissionManager } from './permissions';
import { BlockMoveSchema, DocumentMoveSchema, FsMvSchema, FsRmSchema, SearchFindReplaceSchema } from './types';
import { safetyError } from './write-safety-ledger';

import { planProjectMove } from './project-move';

const CHECKPOINT_LABEL = '自动恢复点';
const CHECKPOINT_ID = /^[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/u;

export interface CheckpointScope {
    notebooks: string[];
    documents: { id: string; path: string; includeDescendants?: boolean }[];
    workspaceWide: boolean;
    migration?: Awaited<ReturnType<typeof planProjectMove>>;
}

export interface AutoCheckpointReceipt {
    tag: string;
    snapshotId: string;
    documentIds: string[];
    scope: 'documents' | 'workspace';
}

export function requiresAutoCheckpoint(category: ToolCategory, action: string): boolean {
    return (category === 'fs' && (action === 'rm' || action === 'mv'))
        || ((category === 'block' || category === 'document') && action === 'move')
        || (category === 'search' && action === 'find_replace')
        || (category === 'tag' && action === 'remove');
}

export function isAutoCheckpointTag(tag: string): boolean {
    const prefix = `${GLOBAL_TIMELINE_TAG_PREFIX}${CHECKPOINT_LABEL}`;
    return tag.startsWith(prefix) && CHECKPOINT_ID.test(tag.slice(prefix.length));
}

export function isAutoCheckpointLabel(label: string): boolean {
    return label.startsWith(`${CHECKPOINT_LABEL}-`);
}

export async function readCheckpointScope(
    client: SiYuanClient, permMgr: PermissionManager, category: ToolCategory, action: string,
    args: Record<string, unknown>,
): Promise<CheckpointScope> {
    await permMgr.reload();
    const notebooks = new Set<string>();
    const documents = new Map<string, CheckpointScope['documents'][number]>();
    function authorize(notebook: string) {
        if (!permMgr.canDelete(notebook)) {
            throw safetyError('permission_denied', '高风险写入需要所有受影响笔记本的可删除权限。');
        }
        notebooks.add(notebook);
    }
    function addDocument(id: string, notebook: string, path: string, includeDescendants = false) {
        authorize(notebook);
        documents.set(id, { id, path: `/${notebook}/${path.replace(/^\/+/, '')}`,
            ...(includeDescendants ? { includeDescendants: true } : {}) });
    }
    async function resolveBlock(id: string, docRoot = false, path?: string) {
        const context = await resolveDocumentContextById(client, id);
        if (docRoot && (context.documentId !== id || (path !== undefined && path !== context.path))) {
            throw safetyError('invalid_arguments', '无法按提交的文档标识和路径核实恢复范围。');
        }
        addDocument(context.documentId, context.notebook, context.path, docRoot);
    }

    let migration: CheckpointScope['migration'];
    const workspaceWide = category === 'tag';
    if (category === 'fs') {
        const rm = action === 'rm';
        const mv = rm ? undefined : FsMvSchema.parse(args);
        const path = mv ? mv.from : FsRmSchema.parse(args).path;
        const source = await resolveFsScopePath(client, permMgr, path, rm ? 'delete' : 'write');
        if (source.type !== 'document') throw safetyError('checkpoint_scope_unverified', '只能为实际思源文档创建恢复点。');
        addDocument(source.id, source.notebook, source.storagePath, true);
        if (mv) authorize((await resolveFsDestinationTarget(client, permMgr, mv.to)).notebook);
    } else if (category === 'block') {
        const parsed = BlockMoveSchema.parse(args);
        const ids = new Set([...(parsed.ids ?? [parsed.id!]), parsed.parentID, parsed.previousID]);
        for (const id of ids) if (id) await resolveBlock(id);
    } else if (category === 'document') {
        const parsed = DocumentMoveSchema.parse(args);
        if (parsed.toID) authorize(await resolveMoveTargetNotebook(client, parsed.toID));
        if (parsed.toNotebook) authorize(parsed.toNotebook);
        if (parsed.sourceProjectId || parsed.targetProjectId || parsed.registerMissingSources !== undefined) {
            if (!parsed.sourceProjectId || !parsed.targetProjectId || !parsed.toID || parsed.fromIDs?.length !== 1) {
                throw safetyError('invalid_arguments', '跨项目迁移需要两个项目 ID、一个原文档 ID 和目标中枢 ID。');
            }
            migration = await planProjectMove(client, permMgr, parsed.fromIDs[0], parsed.toID,
                parsed.sourceProjectId, parsed.targetProjectId, !!parsed.registerMissingSources);
        }
        for (const id of parsed.fromIDs ?? []) await resolveBlock(id, true);
        for (const path of parsed.fromPaths ?? []) {
            const id = path.match(/(?:^|\/)(\d{14}-[a-z0-9]{7})\.sy$/u)?.[1];
            if (!id) throw safetyError('invalid_arguments', '源文档须提供可核对的 .sy 储存路径。');
            await resolveBlock(id, true, path.startsWith('/') ? path : `/${path}`);
        }
    } else if (category === 'search') {
        // 非空且有效的 IDs 才会把内核替换限制在显式目标内。
        const { ids } = SearchFindReplaceSchema.parse(args);
        if (ids.some(id => !/^\d{14}-[a-z0-9]{7}$/u.test(id))) {
            throw safetyError('invalid_arguments', '替换需要非空且有效的文档或块 ID。');
        }
        for (const id of new Set(ids)) await resolveBlock(id);
    } else if (workspaceWide) {
        // 内核没有笔记本范围参数，标签及其子标签可能出现在整个工作区。
        for (const notebook of (await listNotebooks(client)).notebooks) authorize(notebook.id);
    }

    if (!workspaceWide && documents.size === 0) {
        throw safetyError('checkpoint_scope_unverified', '没有可核实的恢复范围，未执行写入。');
    }
    return { notebooks: [...notebooks].sort(), documents: [...documents.values()], workspaceWide, ...(migration && { migration }) };
}

export async function createAutoCheckpoint(
    client: SiYuanClient, requestId: string, scope: CheckpointScope,
): Promise<AutoCheckpointReceipt> {
    const name = `${CHECKPOINT_LABEL}-${requestId.toLowerCase()}`;
    const { node } = await createTimelineNode(client, {
        scope: 'global', name, uniqueRequestTag: true,
    });
    if (!node || node.tag !== createGlobalTimelineTagName(name)) {
        throw safetyError('checkpoint_failed', '内核没有返回本次请求的唯一恢复标签。');
    }
    const manifest = await getRepoSnapshotManifest(client, node.snapshotId).catch(error => {
        if (error instanceof Error && error.message.startsWith('Request timeout after ')) {
            throw new Error(`恢复点文件清单回读超时（/api/repo/getRepoSnapshots）：${error.message}`);
        }
        throw error;
    });
    const snapshot = manifest.snapshots?.find(item => item.id === node.snapshotId);
    if (!snapshot || (!Array.isArray(snapshot.files) && snapshot.count !== 0)) {
        throw safetyError('checkpoint_failed', '无法回读恢复点标签或文件清单。');
    }
    const paths = new Set((snapshot.files ?? [])
        .filter(file => typeof file.path === 'string' && (file.id || file.fileID))
        .map(file => `/${file.path!.replace(/^\/+/, '')}`));
    const documentIds = new Set<string>();
    for (const document of scope.documents) {
        if (!paths.has(document.path)) throw safetyError('checkpoint_failed', '恢复点未包含写入目标文档。');
        documentIds.add(document.id);
        if (!document.includeDescendants) continue;
        const prefix = `${document.path.slice(0, -3)}/`;
        for (const path of paths) {
            if (!path.startsWith(prefix)) continue;
            const id = path.match(/\/(\d{14}-[a-z0-9]{7})\.sy$/u)?.[1];
            if (id) documentIds.add(id);
        }
    }
    if (scope.migration && (documentIds.size !== scope.migration.inv.docs.length || scope.migration.inv.docs.some(id => !documentIds.has(id)))) {
        throw safetyError('checkpoint_failed', '恢复点与待迁移子树的文档集合不一致。');
    }
    return { tag: node.tag, snapshotId: node.snapshotId, documentIds: [...documentIds],
        scope: scope.workspaceWide ? 'workspace' : 'documents' };
}
