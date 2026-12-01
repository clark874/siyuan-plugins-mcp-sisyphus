import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resolveProjectSourceHostId } from '@/core/project-source-host';

import {
    PROJECT_SOURCE_REGISTRY_PATH,
    identifyProjectSource,
    listProjectSources,
    readProjectSource,
    readProjectSourceState,
    registerProjectSource,
    resolveProjectSource,
    scanProjectManifest,
} from '@/core/project-sources';

function createStorageClient() {
    const files = new Map<string, string>();
    return {
        files,
        client: {
            async readFile(filePath: string) {
                const value = files.get(filePath);
                if (value === undefined) throw new Error(`File not found: ${filePath}`);
                return value;
            },
            async writeFile(filePath: string, content: string) {
                files.set(filePath, content);
            },
        } as never,
    };
}

function createDirectoryProject() {
    const root = mkdtempSync(path.join(os.tmpdir(), 'sisyphus-project-source-'));
    mkdirSync(path.join(root, 'src'));
    mkdirSync(path.join(root, 'data'));
    mkdirSync(path.join(root, 'node_modules'));
    writeFileSync(path.join(root, 'src/index.ts'), 'export const answer = 42;\n');
    writeFileSync(path.join(root, 'data/input.csv'), 'id,value\n1,42\n');
    writeFileSync(path.join(root, 'README.md'), '# Demo\n');
    writeFileSync(path.join(root, 'node_modules/cache.js'), 'generated');
    return root;
}

describe('project source registry', () => {
    it('首次沿用已有编号，此后系统主机名变化不切换绑定', () => {
        const home = mkdtempSync(path.join(os.tmpdir(), 'sisyphus-host-'));
        vi.stubEnv('SIYUAN_MCP_HOST_ID', '');
        const userHome = vi.spyOn(os, 'homedir').mockReturnValue(home);
        const hostname = vi.spyOn(os, 'hostname').mockReturnValue('macbook.local');
        try {
            const stable = resolveProjectSourceHostId();
            hostname.mockReturnValue('macbook-5.local');
            expect(resolveProjectSourceHostId()).toBe(stable);
            expect(readFileSync(path.join(home, '.siyuan-sisyphus', 'project-source-host-id'), 'utf8').trim()).toBe(stable);
        } finally {
            userHome.mockRestore();
            hostname.mockRestore();
            vi.unstubAllEnvs();
        }
    });

    it('initializes when SiYuan returns a missing-file JSON envelope', async () => {
        const root = createDirectoryProject();
        const files = new Map<string, string>();
        const client = {
            async readFile(filePath: string) {
                return files.get(filePath) ?? JSON.stringify({ code: 404, msg: 'file not found', data: null });
            },
            async writeFile(filePath: string, content: string) {
                files.set(filePath, content);
            },
        } as never;

        const registered = await registerProjectSource(client, {
            projectId: 'envelope-project',
            workspaceRoot: root,
            sourceKind: 'directory',
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        expect(registered).toMatchObject({ projectId: 'envelope-project', manifestStatus: 'available', manifest: { manifestHash: expect.stringMatching(/^sha256:v1:/) } });
        expect(JSON.parse(files.get(PROJECT_SOURCE_REGISTRY_PATH)!).projects).toHaveLength(1);
    });

    it('registers a portable identity separately from the host binding', async () => {
        const root = createDirectoryProject();
        const realRoot = realpathSync(root);
        const { client, files } = createStorageClient();

        const result = await registerProjectSource(client, {
            projectId: 'demo-project',
            workspaceRoot: root,
            sourceKind: 'directory',
            hubBlockId: '20260822100000-hub0001',
            manifestBlockId: '20260822100001-man0001',
            coverage: 'complete',
            access: 'read-only',
            coreFiles: [
                { relativePath: 'src/index.ts', role: 'source' },
                { relativePath: 'data/input.csv', role: 'data' },
            ],
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        expect(result).toMatchObject({
            projectId: 'demo-project',
            sourceKind: 'directory',
            coverage: 'complete',
            binding: {
                hostId: 'host-test',
                workspaceRoot: realRoot,
                checkoutKind: 'plain-directory',
                access: 'read-only',
                status: 'available',
            },
        });
        const stored = JSON.parse(files.get(PROJECT_SOURCE_REGISTRY_PATH)!);
        expect(stored.projects[0].workspaceRoot).toBeUndefined();
        expect(stored.projects[0].bindings['host-test'].workspaceRoot).toBe(realRoot);
    });

    it('按当前主机绑定识别根目录、子目录与最长路径，并隐藏本机路径', async () => {
        const root = createDirectoryProject();
        const nested = path.join(root, 'src');
        const { client } = createStorageClient();
        await registerProjectSource(client, {
            projectId: 'root-project', workspaceRoot: root, sourceKind: 'directory',
            hubBlockId: '20260903000000-root001',
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });
        await registerProjectSource(client, {
            projectId: 'nested-project', workspaceRoot: nested, sourceKind: 'directory',
            hubBlockId: '20260903000001-nest001',
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        const exact = await identifyProjectSource(client, { cwd: root }, { hostId: 'host-test' });
        const longest = await identifyProjectSource(client, { cwd: nested }, { hostId: 'host-test' });
        expect(exact).toEqual({
            matched: true,
            projectId: 'root-project',
            hubBlockId: '20260903000000-root001',
            sourceKind: 'directory',
            bindingStatus: 'available',
            matchType: 'exact',
            localPathsIncluded: false,
        });
        expect(longest).toEqual({
            matched: true,
            projectId: 'nested-project',
            hubBlockId: '20260903000001-nest001',
            sourceKind: 'directory',
            bindingStatus: 'available',
            matchType: 'exact',
            localPathsIncluded: false,
        });
        expect(JSON.stringify(longest)).not.toContain(realpathSync(root));
        expect(longest).not.toHaveProperty('workspaceRoot');
        expect(longest).not.toHaveProperty('cwd');

        await registerProjectSource(client, {
            projectId: 'nested-project-peer', workspaceRoot: nested, sourceKind: 'directory',
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });
        const ambiguous = await identifyProjectSource(client, { cwd: nested }, { hostId: 'host-test' });
        expect(ambiguous).toMatchObject({
            matched: false,
            reason: 'ambiguous_project_for_cwd',
            candidates: [{ projectId: 'nested-project' }, { projectId: 'nested-project-peer' }],
        });
        expect(JSON.stringify(ambiguous)).not.toContain(realpathSync(root));

        await expect(identifyProjectSource(client, { cwd: 'relative/path' }, { hostId: 'host-test' }))
            .rejects.toThrow(/absolute/i);
        await expect(identifyProjectSource(client, { cwd: path.join(root, 'README.md') }, { hostId: 'host-test' }))
            .rejects.toThrow(/directory/i);
        expect(await identifyProjectSource(client, { cwd: root }, { hostId: 'other-host' }))
            .toMatchObject({ matched: false, reason: 'no_registered_project_for_cwd' });
        expect(await identifyProjectSource(client, { cwd: path.join(root, 'missing') }, { hostId: 'host-test' }))
            .toMatchObject({ matched: false, reason: 'cwd_unavailable_on_binding_host' });
    });

    it('builds an A/B/C manifest without reading excluded cache trees', async () => {
        const root = createDirectoryProject();
        const { client } = createStorageClient();
        await registerProjectSource(client, {
            projectId: 'demo-project',
            workspaceRoot: root,
            sourceKind: 'directory',
            coverage: 'complete',
            coreFiles: [
                { relativePath: 'src/index.ts', role: 'source' },
                { relativePath: 'data/input.csv', role: 'data' },
            ],
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        const manifest = await scanProjectManifest(client, {
            projectId: 'demo-project',
            maxEntries: 100,
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        expect(manifest.counts).toEqual({ a: 2, b: 1, c: 1 });
        expect(manifest.coreFiles).toEqual(expect.arrayContaining([
            expect.objectContaining({ relativePath: 'src/index.ts', tier: 'A', role: 'source', hash: expect.stringMatching(/^sha256:/) }),
            expect.objectContaining({ relativePath: 'data/input.csv', tier: 'A', role: 'data', hash: expect.stringMatching(/^sha256:/) }),
        ]));
        expect(manifest.exclusions).toEqual(expect.arrayContaining([
            expect.objectContaining({ relativePath: 'node_modules', reason: 'dependency_cache' }),
        ]));
        expect(JSON.stringify(manifest)).not.toContain('cache.js');
        expect(manifest.manifestHash).toMatch(/^sha256:v1:[a-f0-9]{64}$/);

        const rescanned = await scanProjectManifest(client, {
            projectId: 'demo-project',
            maxEntries: 100,
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });
        expect(rescanned.manifestHash).toBe(manifest.manifestHash);
    });

    it('accepts a curated include path that identifies one file', async () => {
        const root = createDirectoryProject();
        const { client } = createStorageClient();
        await registerProjectSource(client, {
            projectId: 'curated-project',
            workspaceRoot: root,
            sourceKind: 'directory',
            coverage: 'curated',
            includePaths: ['README.md'],
            coreFiles: [{ relativePath: 'README.md', role: 'source' }],
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        const manifest = await scanProjectManifest(client, {
            projectId: 'curated-project',
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        expect(manifest.counts).toEqual({ a: 1, b: 0, c: 0 });
        expect(manifest.coreFiles[0]).toMatchObject({ relativePath: 'README.md', role: 'source' });
    });

    it('fails closed when filesystem traversal exceeds the configured ceiling', async () => {
        const root = createDirectoryProject();
        const { client } = createStorageClient();
        await registerProjectSource(client, {
            projectId: 'bounded-project',
            workspaceRoot: root,
            sourceKind: 'directory',
            coverage: 'complete',
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        await expect(scanProjectManifest(client, {
            projectId: 'bounded-project',
            maxEntries: 2,
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] })).rejects.toThrow(/maxEntries=2/);
    });

    it('keeps A-tier metadata when the total hash-read budget is exhausted', async () => {
        const root = createDirectoryProject();
        const { client } = createStorageClient();
        await registerProjectSource(client, {
            projectId: 'hash-budget-project',
            workspaceRoot: root,
            sourceKind: 'directory',
            coverage: 'complete',
            coreFiles: [
                { relativePath: 'data/input.csv', role: 'data' },
                { relativePath: 'src/index.ts', role: 'source' },
            ],
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        const manifest = await scanProjectManifest(client, {
            projectId: 'hash-budget-project',
            maxTotalHashBytes: 20,
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        expect(manifest.coreFiles).toEqual(expect.arrayContaining([
            expect.objectContaining({ relativePath: 'data/input.csv', hash: expect.stringMatching(/^sha256:/) }),
            expect.objectContaining({ relativePath: 'src/index.ts', hashStatus: 'skipped_total_budget' }),
        ]));
        expect(manifest.hashBytesRead).toBeLessThanOrEqual(20);
        expect(manifest.hashCoverageComplete).toBe(false);
    });

    it('resolves only registered relative paths and never returns file content', async () => {
        const root = createDirectoryProject();
        const { client } = createStorageClient();
        await registerProjectSource(client, {
            projectId: 'demo-project',
            workspaceRoot: root,
            sourceKind: 'directory',
            coverage: 'complete',
            coreFiles: [{ relativePath: 'src/index.ts', role: 'source' }],
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });
        await scanProjectManifest(client, { projectId: 'demo-project' }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        const resolved = await resolveProjectSource(client, {
            projectId: 'demo-project',
            relativePath: 'src/index.ts',
        }, { hostId: 'host-test' });

        expect(resolved).toMatchObject({
            projectId: 'demo-project',
            relativePath: 'src/index.ts',
            resolvedPath: path.join(realpathSync(root), 'src/index.ts'),
            listed: true,
            exists: true,
            contentRead: false,
            entry: { tier: 'A', role: 'source' },
        });
        expect(JSON.stringify(resolved)).not.toContain(readFileSync(path.join(root, 'src/index.ts'), 'utf8'));
        await expect(resolveProjectSource(client, {
            projectId: 'demo-project',
            relativePath: '../secret.txt',
        }, { hostId: 'host-test' })).rejects.toThrow(/relativePath/i);
        await expect(resolveProjectSource(client, {
            projectId: 'demo-project',
            relativePath: 'C:\\secret.txt',
        }, { hostId: 'host-test' })).rejects.toThrow(/relativePath/i);
    });

    it('reads one listed UTF-8 text file with bounded character pagination and no absolute path disclosure', async () => {
        const root = createDirectoryProject();
        const { client } = createStorageClient();
        await registerProjectSource(client, {
            projectId: 'readable-project',
            workspaceRoot: root,
            sourceKind: 'directory',
            coverage: 'complete',
            coreFiles: [{ relativePath: 'src/index.ts', role: 'source' }],
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });
        await scanProjectManifest(client, { projectId: 'readable-project' }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        const result = await readProjectSource(client, {
            projectId: 'readable-project',
            relativePath: 'src/index.ts',
            offset: 7,
            limit: 5,
        }, { hostId: 'host-test' });

        expect(result).toMatchObject({
            projectId: 'readable-project',
            relativePath: 'src/index.ts',
            bindingStatus: 'available',
            listed: true,
            readable: true,
            contentRead: true,
            revisionVerified: false,
            contentHashVerified: true,
            encoding: 'utf-8',
            offset: 7,
            returnedChars: 5,
            totalChars: 26,
            truncated: true,
            nextOffset: 12,
            content: 'const',
        });
        expect(result).not.toHaveProperty('resolvedPath');
        expect(JSON.stringify(result)).not.toContain(realpathSync(root));
    });

    it('returns status without content for unlisted, binary, oversized, and sensitive project files', async () => {
        const root = createDirectoryProject();
        writeFileSync(path.join(root, 'data/blob.bin'), Buffer.from([0, 1, 2, 3]));
        writeFileSync(path.join(root, 'data/other.bin'), Buffer.from([4, 5, 6, 7]));
        writeFileSync(path.join(root, 'large.txt'), 'x'.repeat(1024 * 1024 + 1));
        writeFileSync(path.join(root, '.env'), 'TOKEN=do-not-return-this-value\n');
        const { client } = createStorageClient();
        await registerProjectSource(client, {
            projectId: 'bounded-read-project',
            workspaceRoot: root,
            sourceKind: 'directory',
            coverage: 'complete',
            coreFiles: [
                { relativePath: 'data/blob.bin', role: 'data' },
                { relativePath: 'large.txt', role: 'data' },
                { relativePath: '.env', role: 'config' },
            ],
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });
        await scanProjectManifest(client, {
            projectId: 'bounded-read-project',
            maxHashBytes: 2 * 1024 * 1024,
            maxTotalHashBytes: 4 * 1024 * 1024,
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });
        writeFileSync(path.join(root, 'after-scan.txt'), 'not listed');

        const binary = await readProjectSource(client, {
            projectId: 'bounded-read-project', relativePath: 'data/blob.bin',
        }, { hostId: 'host-test' });
        expect(binary).toMatchObject({ listed: true, readable: false, contentRead: false, reason: 'binary_file', hash: expect.stringMatching(/^sha256:/) });
        expect(binary).not.toHaveProperty('content');

        const binaryTierB = await readProjectSource(client, {
            projectId: 'bounded-read-project', relativePath: 'data/other.bin',
        }, { hostId: 'host-test' });
        expect(binaryTierB).toMatchObject({
            listed: true,
            readable: false,
            contentRead: false,
            reason: 'binary_file',
            hash: expect.stringMatching(/^sha256:/),
            hashSource: 'current',
        });

        const oversized = await readProjectSource(client, {
            projectId: 'bounded-read-project', relativePath: 'large.txt',
        }, { hostId: 'host-test' });
        expect(oversized).toMatchObject({ listed: true, readable: false, contentRead: false, reason: 'file_too_large', hash: expect.stringMatching(/^sha256:/) });

        const sensitive = await readProjectSource(client, {
            projectId: 'bounded-read-project', relativePath: '.env',
        }, { hostId: 'host-test' });
        expect(sensitive).toMatchObject({ listed: true, readable: false, contentRead: false, reason: 'sensitive_path' });
        expect(JSON.stringify(sensitive)).not.toContain('do-not-return-this-value');

        const unlisted = await readProjectSource(client, {
            projectId: 'bounded-read-project', relativePath: 'after-scan.txt',
        }, { hostId: 'host-test' });
        expect(unlisted).toMatchObject({ listed: false, readable: false, contentRead: false, reason: 'not_listed' });
        expect(JSON.stringify(unlisted)).not.toContain('not listed');
    });

    it('redacts secret-like values before returning source text', async () => {
        const root = createDirectoryProject();
        writeFileSync(path.join(root, 'src/config.json'), JSON.stringify({ enabled: true, apiKey: 'live-secret-value' }));
        const { client } = createStorageClient();
        await registerProjectSource(client, {
            projectId: 'redacted-project',
            workspaceRoot: root,
            sourceKind: 'directory',
            coverage: 'complete',
            coreFiles: [{ relativePath: 'src/config.json', role: 'config' }],
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });
        await scanProjectManifest(client, { projectId: 'redacted-project' }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        const result = await readProjectSource(client, {
            projectId: 'redacted-project', relativePath: 'src/config.json',
        }, { hostId: 'host-test' });
        expect(result).toMatchObject({ listed: true, readable: true, contentRead: true, redacted: true });
        expect((result as any).content).toContain('[REDACTED]');
        expect((result as any).content).not.toContain('live-secret-value');
    });

    it('rejects a symlink that resolves outside the registered root', async () => {
        const root = createDirectoryProject();
        const outside = mkdtempSync(path.join(os.tmpdir(), 'sisyphus-project-outside-'));
        writeFileSync(path.join(outside, 'secret.txt'), 'secret');
        symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'outside-link'));
        const { client } = createStorageClient();
        await registerProjectSource(client, {
            projectId: 'demo-project',
            workspaceRoot: root,
            sourceKind: 'directory',
            coverage: 'complete',
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        await expect(resolveProjectSource(client, {
            projectId: 'demo-project',
            relativePath: 'outside-link',
        }, { hostId: 'host-test' })).rejects.toThrow(/outside|symlink|root/i);
        await scanProjectManifest(client, { projectId: 'demo-project' }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });
        await expect(readProjectSource(client, {
            projectId: 'demo-project',
            relativePath: 'outside-link',
        }, { hostId: 'host-test' })).resolves.toMatchObject({
            listed: false,
            readable: false,
            contentRead: false,
            reason: 'not_listed',
        });
    });

    it('detects a stale git binding after the checkout revision changes', async () => {
        const root = mkdtempSync(path.join(os.tmpdir(), 'sisyphus-project-git-'));
        execFileSync('git', ['init', '-q', root]);
        execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com']);
        execFileSync('git', ['-C', root, 'config', 'user.name', 'Sisyphus Test']);
        writeFileSync(path.join(root, 'README.md'), '# one\n');
        execFileSync('git', ['-C', root, 'add', 'README.md']);
        execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'one']);
        const { client } = createStorageClient();
        await registerProjectSource(client, {
            projectId: 'git-project',
            workspaceRoot: root,
            sourceKind: 'git',
            coverage: 'tracked',
            coreFiles: [{ relativePath: 'README.md', role: 'source' }],
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });
        await scanProjectManifest(client, { projectId: 'git-project' }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        writeFileSync(path.join(root, 'README.md'), '# two\n');
        execFileSync('git', ['-C', root, 'add', 'README.md']);
        execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'two']);

        await registerProjectSource(client, {
            projectId: 'git-project',
            workspaceRoot: root,
            sourceKind: 'git',
            coverage: 'tracked',
            scanImmediately: false,
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        const [listed] = (await listProjectSources(client, {}, { hostId: 'host-test' })).data;
        expect(listed.binding.status).toBe('stale');
        expect(listed.revision).toBe(listed.manifest.revision);
        expect(listed.binding.workspaceRoot).toBeUndefined();
        const state = await readProjectSourceState(client, 'git-project', { hostId: 'host-test' });
        expect(state.bindingStatus).toBe('stale');

        const read = await readProjectSource(client, {
            projectId: 'git-project', relativePath: 'README.md',
        }, { hostId: 'host-test' });
        expect(read).toMatchObject({
            bindingStatus: 'stale',
            listed: true,
            readable: false,
            contentRead: false,
            revisionVerified: false,
            reason: 'binding_not_available',
        });
        expect(read).not.toHaveProperty('content');
        const updated = await scanProjectManifest(client, { projectId: 'git-project' }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });
        execFileSync('git', ['-C', root, 'checkout', '-q', 'HEAD~1']);
        await expect(scanProjectManifest(client, { projectId: 'git-project' }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] }))
            .rejects.toMatchObject({ detailCode: 'project_manifest_revision_not_forward' });
        expect((await readProjectSourceState(client, 'git-project', { hostId: 'host-test' })).record?.manifest?.revision)
            .toBe(updated.revision);

        await registerProjectSource(client, { projectId: 'git-project', workspaceRoot: root, sourceKind: 'git' }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });
        await scanProjectManifest(client, { projectId: 'git-project' }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });
        expect((await readProjectSourceState(client, 'git-project', { hostId: 'host-test' })).record?.bindings['host-test'])
            .not.toHaveProperty('registeredAgainstManifestHash');
    });

    it('does not report a dirty Git file as revision verified', async () => {
        const root = mkdtempSync(path.join(os.tmpdir(), 'sisyphus-project-git-dirty-'));
        execFileSync('git', ['init', '-q', root]);
        execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com']);
        execFileSync('git', ['-C', root, 'config', 'user.name', 'Sisyphus Test']);
        writeFileSync(path.join(root, 'README.md'), '# clean\n');
        execFileSync('git', ['-C', root, 'add', 'README.md']);
        execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'clean']);
        const { client } = createStorageClient();
        await registerProjectSource(client, {
            projectId: 'dirty-git-project',
            workspaceRoot: root,
            sourceKind: 'git',
            coverage: 'tracked',
            coreFiles: [{ relativePath: 'README.md', role: 'source' }],
        }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });
        await scanProjectManifest(client, { projectId: 'dirty-git-project' }, { hostId: 'host-test', allowedWorkspaceRoots: [realpathSync(root)] });

        const clean = await readProjectSource(client, {
            projectId: 'dirty-git-project', relativePath: 'README.md',
        }, { hostId: 'host-test' });
        expect(clean).toMatchObject({ bindingStatus: 'available', contentRead: true, revisionVerified: true, contentHashVerified: true });

        writeFileSync(path.join(root, 'README.md'), '# dirty\n');
        const dirty = await readProjectSource(client, {
            projectId: 'dirty-git-project', relativePath: 'README.md',
        }, { hostId: 'host-test' });
        expect(dirty).toMatchObject({ bindingStatus: 'available', contentRead: true, revisionVerified: false, contentHashVerified: false });
        expect((dirty as any).content).toContain('dirty');
    });
});
