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
    return client.requestRead<{ snapshots: RepoSnapshot[] }>('/api/repo/getRepoTagSnapshots', {}, SNAPSHOT_REQUEST_OPTIONS);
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
