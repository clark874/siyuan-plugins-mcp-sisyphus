import type { SiYuanClient } from '../../api/client';
import { querySQLWithMeta } from '../../api/search';
import type { PermissionManager } from '../../core/permissions';
import type { SearchListAtomsSchema } from '../../core/types';
import { redactText } from '../../shared/text-security';
import { escapeSqlString } from '../internal/context';
import { createJsonResult } from '../internal/shared';

const PROJECT_ATTRIBUTE_NAMES = "('custom-source-project-id','custom-knowledge-project-id')";
const quote = (value: string) => `'${escapeSqlString(value)}'`;
const quoteList = (values: string[]) => values.map(quote).join(',');

/** 项目归属来自块属性。旧来源属性和知识属性冲突时，不把块归入任一项目。 */
export function atomProjectCondition(projectId: string, blockColumn: 'b.id' | 'blocks.id'): string {
    return `EXISTS (SELECT 1 FROM attributes scope WHERE scope.block_id=${blockColumn}
        AND scope.name IN ${PROJECT_ATTRIBUTE_NAMES} AND scope.value=${quote(projectId)})
        AND NOT EXISTS (SELECT 1 FROM attributes scope WHERE scope.block_id=${blockColumn}
        AND scope.name IN ${PROJECT_ATTRIBUTE_NAMES} AND trim(scope.value)<>'' AND scope.value<>${quote(projectId)})`;
}

export function excludedNotebookCondition(permMgr: PermissionManager, notebookColumn: 'b.box' | 'box'): string {
    const denied = Object.entries(permMgr.getAll?.() ?? {}).filter(([, access]) => access === 'none').map(([box]) => box);
    return denied.length ? `AND ${notebookColumn} NOT IN (${quoteList(denied)})` : '';
}

interface AtomRow {
    id: string;
    box: string;
    root_id: string;
    hpath: string;
    name: string;
    alias: string;
    preview: string;
    updated: string;
    atom_type: string;
    project_id?: string;
    workstream?: string;
    verification_status?: string;
}

export async function listAtoms(client: SiYuanClient, permMgr: PermissionManager, args: ReturnType<typeof SearchListAtomsSchema.parse>) {
    await permMgr.reload();
    const page = args.page ?? 1;
    const pageSize = args.pageSize ?? 20;
    const { rows, kernelTruncated } = await querySQLWithMeta(client, `
        /* list_atoms */ SELECT DISTINCT b.id,b.box,b.root_id,b.hpath,b.name,b.alias,b.updated,
            substr(b.content,1,160) AS preview,atom.value AS atom_type,
            COALESCE(NULLIF(project.value,''),source.value) AS project_id,
            workstream.value AS workstream,verification.value AS verification_status
        FROM attributes atom JOIN blocks b ON b.id=atom.block_id
        LEFT JOIN attributes project ON project.block_id=b.id AND project.name='custom-knowledge-project-id'
        LEFT JOIN attributes source ON source.block_id=b.id AND source.name='custom-source-project-id'
        LEFT JOIN attributes workstream ON workstream.block_id=b.id AND workstream.name='custom-knowledge-workstream'
        LEFT JOIN attributes verification ON verification.block_id=b.id AND verification.name='custom-verification-status'
        WHERE atom.name='custom-atom-type' AND trim(atom.value)<>''
        AND NOT EXISTS (SELECT 1 FROM attributes lhs JOIN attributes rhs
            ON rhs.block_id=lhs.block_id AND rhs.name=lhs.name AND rhs.value<>lhs.value
            WHERE lhs.block_id=b.id AND lhs.name IN (
                'custom-atom-type','custom-knowledge-project-id','custom-source-project-id',
                'custom-knowledge-workstream','custom-verification-status'))
        AND (COALESCE(project.value,'')='' OR COALESCE(source.value,'')='' OR project.value=source.value)
        ${excludedNotebookCondition(permMgr, 'b.box')}
        ${args.projectId ? `AND ${atomProjectCondition(args.projectId, 'b.id')}` : ''}
        ${args.rootIds ? `AND b.root_id IN (${quoteList(args.rootIds)})` : ''}
        ${args.atomTypes ? `AND atom.value IN (${quoteList(args.atomTypes)})` : ''}
        ${args.workstream ? `AND workstream.value=${quote(args.workstream)}` : ''}
        ${args.verificationStatus ? `AND verification.value=${quote(args.verificationStatus)}` : ''}
        ORDER BY b.id DESC LIMIT ${pageSize + 1} OFFSET ${(page - 1) * pageSize}
    `);
    const readable = (rows as AtomRow[]).filter(row => row?.id && row.box && permMgr.canRead(row.box));
    const items = readable.slice(0, pageSize).map(row => ({
        id: row.id, rootId: row.root_id, notebookId: row.box, hpath: row.hpath,
        name: redactText(row.name ?? '').content, alias: redactText(row.alias ?? '').content,
        updated: row.updated, atomType: row.atom_type, projectId: row.project_id ?? undefined,
        workstream: row.workstream ?? undefined, verificationStatus: row.verification_status ?? undefined,
        preview: redactText(row.preview ?? '').content,
    }));
    return createJsonResult({
        items, page, pageSize, hasNextPage: readable.length > pageSize || kernelTruncated,
        index: 'atom_attributes',
        ...(kernelTruncated ? { partial: true, reason: 'kernel_truncated' } : {}),
    });
}
