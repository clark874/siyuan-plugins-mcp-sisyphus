import type { SiYuanClient } from './client';

export interface RepoSnapshot {
    id: string;
    memo?: string;
    tag?: string;
    tags?: string[];
    created?: string;
    updated?: string;
    hCreated?: string;
    size?: number;
    count?: number;
    files?: RepoSnapshotFileChange[];
    [key: string]: unknown;
}

export interface RepoSnapshotsResult {
    snapshots: RepoSnapshot[];
    pageCount: number;
    totalCount: number;
}

export interface RepoSnapshotFileChange {
    id?: string;
    fileID?: string;
    path?: string;
    title?: string;
    name?: string;
    hash?: string;
    hSize?: string;
    updated?: string;
    [key: string]: unknown;
}

export interface RepoSnapshotDiffResult {
    addsLeft?: RepoSnapshotFileChange[];
    updatesLeft?: RepoSnapshotFileChange[];
    updatesRight?: RepoSnapshotFileChange[];
    removesRight?: RepoSnapshotFileChange[];
    left?: unknown;
    right?: unknown;
    leftIndex?: unknown;
    rightIndex?: unknown;
}

export interface RepoSnapshotFileContent {
    title: string;
    content: string;
    displayInText: boolean;
    updated: string;
}

// 标签读取会遍历仓库全部快照标签，创建快照也可能等待仓库同步。
const SNAPSHOT_REQUEST_OPTIONS = { timeoutMs: 15_000 };
const SNAPSHOT_WRITE_OPTIONS = { timeoutMs: 30_000 };

export async function createSnapshot(client: SiYuanClient, memo = '', timeoutMs = SNAPSHOT_WRITE_OPTIONS.timeoutMs): Promise<{ id: string; created: boolean } | null> {
    return client.requestWrite('/api/repo/createSnapshot', { memo }, { timeoutMs });
}

export async function tagSnapshot(client: SiYuanClient, id: string, name = ''): Promise<unknown> {
    return client.requestWrite('/api/repo/tagSnapshot', { id, name }, SNAPSHOT_WRITE_OPTIONS);
}

export async function getRepoSnapshots(client: SiYuanClient, page = 1): Promise<RepoSnapshotsResult> {
    return client.requestRead<RepoSnapshotsResult>('/api/repo/getRepoSnapshots', { page }, SNAPSHOT_REQUEST_OPTIONS);
}

export async function getRepoSnapshotManifest(client: SiYuanClient, id: string): Promise<RepoSnapshotsResult> {
    return client.requestRead('/api/repo/getRepoSnapshots', { id, includeFiles: true, page: 1 }, SNAPSHOT_REQUEST_OPTIONS);
}

export async function getRepoTagSnapshots(client: SiYuanClient): Promise<{ snapshots: RepoSnapshot[] }> {
    const endpoint = '/api/repo/getRepoTagSnapshots';
    try {
        return await client.requestRead<{ snapshots: RepoSnapshot[] }>(endpoint, {}, { timeoutMs: 90_000 });
    } catch (error) {
        if (error instanceof Error && error.message.startsWith('Request timeout after ')) {
            throw new Error(`全库快照标签回读超时（${endpoint}）：${error.message}`);
        }
        throw error;
    }
}

export async function removeRepoTagSnapshot(client: SiYuanClient, tag: string): Promise<unknown> {
    return client.requestWrite('/api/repo/removeRepoTagSnapshot', { tag });
}

export async function diffRepoSnapshots(
    client: SiYuanClient,
    left: string,
    right: string,
): Promise<RepoSnapshotDiffResult> {
    return client.requestRead<RepoSnapshotDiffResult>('/api/repo/diffRepoSnapshots', { left, right });
}

export async function openRepoSnapshotFile(client: SiYuanClient, id: string): Promise<RepoSnapshotFileContent> {
    return client.requestRead<RepoSnapshotFileContent>('/api/repo/openRepoSnapshotFile', { id });
}

export async function rollbackRepoSnapshotFile(client: SiYuanClient, id: string): Promise<unknown> {
    return client.requestWrite('/api/repo/rollbackRepoSnapshotFile', { id });
}

// 标签目录只提供名称。创建时检查冲突，不逐个展开历史快照和文件清单。
export async function repoTagNames(client: SiYuanClient): Promise<string[]> {
    try {
        const rows = await client.requestRead<Array<{ name: string; isDir?: boolean; isSymlink?: boolean }>>('/api/file/readDir', { path: '/repo/refs/tags' });
        if (Array.isArray(rows) && rows.every(row => typeof row.name === 'string' && !row.isDir && !row.isSymlink)) {
            return rows.map(row => row.name).sort();
        }
    } catch { /* 不开放仓库目录的内核继续使用完整接口。 */ }
    return (await getRepoTagSnapshots(client)).snapshots.map(item => item.tag).filter((tag): tag is string => !!tag).sort();
}

// 仅接受生成的单层时间线标签。回读失败时仍需通过内核的完整标签核验。
export async function readRepoTagId(client: SiYuanClient, tag: string): Promise<string | undefined> {
    if (/^sisyphustimeline_[^/\\\x00-\x1f]+$/u.test(tag)) {
        try {
            const target = (await client.readFile('/repo/refs/tags/' + tag)).trim();
            if (/^[a-f0-9]{40}$/u.test(target)) return target;
            // 仅信任指向该标签文件的明确缺失响应。目录未开放或权限错误不得当成标签不存在。
            const missing = JSON.parse(target);
            if (missing?.code === 404 && missing.msg?.includes('/repo/refs/tags/' + tag)
                && missing.msg.endsWith('no such file or directory')) return undefined;
        } catch { /* 回退到内核接口。 */ }
    }
    return (await getRepoTagSnapshots(client)).snapshots.find(item => item.tag === tag)?.id;
}
