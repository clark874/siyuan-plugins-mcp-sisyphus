import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';

import type { SiYuanClient } from '../api/client';
import * as searchApi from '../api/search';
import { redactText } from '../shared/text-security';
import {
    PROJECT_SOURCE_ACCESSES,
    PROJECT_SOURCE_COVERAGES,
    PROJECT_SOURCE_KINDS,
    PROJECT_SOURCE_ROLES,
    PROJECT_SOURCE_STATUSES,
} from './project-source-contract';
import { resolveProjectSourceHostId } from './project-source-host';
import { hashWriteState } from './write-safety-hash';

export const PROJECT_SOURCE_REGISTRY_PATH = '/data/storage/petal/siyuan-plugins-mcp-sisyphus/projectSourcesV1.json';
export const PROJECT_SOURCE_SCHEMA_VERSION = 1;

export {
    PROJECT_SOURCE_ACCESSES,
    PROJECT_SOURCE_COVERAGES,
    PROJECT_SOURCE_KINDS,
    PROJECT_SOURCE_ROLES,
    PROJECT_SOURCE_STATUSES,
};

export type ProjectSourceKind = typeof PROJECT_SOURCE_KINDS[number];
export type ProjectSourceCoverage = typeof PROJECT_SOURCE_COVERAGES[number];
export type ProjectSourceRole = typeof PROJECT_SOURCE_ROLES[number];
export type ProjectSourceAccess = typeof PROJECT_SOURCE_ACCESSES[number];
export type ProjectSourceStatus = typeof PROJECT_SOURCE_STATUSES[number];

export interface ProjectCoreFile {
    relativePath: string;
    role: ProjectSourceRole;
}

export interface ProjectExclusionRule {
    relativePath: string;
    reason: string;
}

export interface ProjectManifestEntry {
    relativePath: string;
    tier: 'A' | 'B';
    role?: ProjectSourceRole;
    type: string;
    size: number;
    modifiedAt: string;
    sourceRevision: string;
    hash?: string;
    hashStatus?: 'skipped_too_large' | 'skipped_total_budget';
}

export interface ProjectManifestExclusion {
    relativePath: string;
    reason: string;
    kind: 'directory' | 'file' | 'symlink' | 'special';
}

export interface ProjectSourceManifest {
    generatedAt: string;
    coverage: ProjectSourceCoverage;
    revision: string;
    manifestHash: string;
    counts: { a: number; b: number; c: number };
    entries: ProjectManifestEntry[];
    exclusions: ProjectManifestExclusion[];
    missingCore: string[];
    truncated: false;
}

export interface ProjectHostBinding {
    hostId: string;
    workspaceRoot: string;
    checkoutKind: 'git-clone' | 'git-worktree' | 'plain-directory';
    revision: string;
    verifiedAt: string;
    registeredAgainstManifestHash?: string;
    access: ProjectSourceAccess;
    status: ProjectSourceStatus;
}

export interface ProjectSourceRecord {
    projectId: string;
    hubBlockId?: string;
    manifestBlockId?: string;
    sourceKind: ProjectSourceKind;
    repository?: string;
    revision: string;
    coverage: ProjectSourceCoverage;
    coreFiles: ProjectCoreFile[];
    includePaths: string[];
    exclusions: ProjectExclusionRule[];
    bindings: Record<string, ProjectHostBinding>;
    manifest?: ProjectSourceManifest;
    updatedAt: string;
}

interface ProjectSourceRegistry {
    schemaVersion: 1;
    updatedAt: string;
    projects: ProjectSourceRecord[];
}

interface FileApiErrorEnvelope {
    code: number;
    msg: string;
    data?: unknown;
}

export interface ProjectSourceRuntimeOptions {
    hostId?: string;
}

interface ProjectSourceCommitOptions extends ProjectSourceRuntimeOptions {
    verifiedStateHash?: string;
    authorizeAnchors?: (ids: string[]) => Promise<void>;
}

interface ManifestScanBudget {
    maxEntries?: number;
    maxHashBytes?: number;
    maxTotalHashBytes?: number;
}

export interface RegisterProjectSourceInput extends ManifestScanBudget {
    projectId: string;
    scanImmediately?: boolean;
    workspaceRoot: string;
    sourceKind: ProjectSourceKind;
    hubBlockId?: string;
    manifestBlockId?: string;
    repository?: string;
    coverage?: ProjectSourceCoverage;
    access?: ProjectSourceAccess;
    coreFiles?: ProjectCoreFile[];
    includePaths?: string[];
    exclusions?: ProjectExclusionRule[];
}

export interface ScanProjectManifestInput extends ManifestScanBudget {
    projectId: string;
}

export interface ResolveProjectSourceInput {
    projectId: string;
    relativePath: string;
}

export interface ListProjectSourcesInput {
    query?: string;
    status?: ProjectSourceStatus;
    page?: number;
    pageSize?: number;
}

export interface IdentifyProjectInput {
    cwd: string;
}

export interface ReadProjectSourceInput {
    projectId: string;
    relativePath: string;
    offset?: number;
    limit?: number;
}

const DEFAULT_MAX_ENTRIES = 20_000;
const MAX_ALLOWED_ENTRIES = 50_000;
const DEFAULT_MAX_HASH_BYTES = 64 * 1024 * 1024;
const MAX_ALLOWED_HASH_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_HASH_BYTES = 512 * 1024 * 1024;
const MAX_ALLOWED_TOTAL_HASH_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_PROJECT_TEXT_BYTES = 1024 * 1024;
const MAX_PROJECT_METADATA_HASH_BYTES = 64 * 1024 * 1024;
const DEFAULT_PROJECT_TEXT_CHARS = 8_000;
const MAX_PROJECT_TEXT_CHARS = 20_000;

const PROJECT_TEXT_EXTENSIONS = new Set([
    '.bash', '.bat', '.c', '.cc', '.cfg', '.cmd', '.conf', '.config', '.cpp', '.cs', '.css', '.csv',
    '.do', '.fish', '.go', '.gradle', '.h', '.hpp', '.htm', '.html', '.ini', '.java', '.js', '.json',
    '.json5', '.jsonl', '.jsx', '.kt', '.kts', '.less', '.m', '.markdown', '.md', '.mdx', '.mjs',
    '.php', '.properties', '.ps1', '.py', '.r', '.rb', '.rs', '.sass', '.scala', '.scss', '.sh', '.sql',
    '.svelte', '.swift', '.tex', '.toml', '.ts', '.tsv', '.tsx', '.txt', '.vue', '.xml', '.yaml', '.yml',
    '.zsh',
]);
const PROJECT_TEXT_BASENAMES = new Set([
    'agents', 'authors', 'changelog', 'dockerfile', 'gemfile', 'license', 'makefile', 'notice', 'procfile',
    'rakefile', 'readme', '.babelrc', '.dockerignore', '.editorconfig', '.eslintrc', '.gitattributes',
    '.gitignore', '.nvmrc', '.prettierignore', '.prettierrc', '.stylelintrc',
]);
const SENSITIVE_PROJECT_FILE = /(?:^|[._-])(?:env|credentials?|secrets?|tokens?|cookies?|private[_-]?keys?|id_(?:rsa|dsa|ecdsa|ed25519)|npmrc|pypirc|netrc)(?:$|[._-])/i;

const DEFAULT_EXCLUDED_SEGMENTS: Record<string, string> = {
    '.git': 'version_control_metadata',
    node_modules: 'dependency_cache',
    __pycache__: 'language_cache',
    '.cache': 'cache',
    cache: 'cache',
    coverage: 'generated_output',
    dist: 'generated_output',
    build: 'generated_output',
    target: 'generated_output',
    tmp: 'temporary_output',
    '.tmp': 'temporary_output',
};

function now(): string {
    return new Date().toISOString();
}

type ProjectSourceSemanticErrorCode = 'not_found' | 'invalid_path' | 'invalid_arguments' | 'state_changed' | 'permission_denied';

function projectSourceSemanticError(
    code: ProjectSourceSemanticErrorCode,
    detailCode: string,
    message: string,
    suggestions: string[] = [],
): Error & { code: ProjectSourceSemanticErrorCode; detailCode: string; suggestions?: string[] } {
    return Object.assign(new Error(message), {
        name: 'ProjectSourceError',
        code,
        detailCode,
        ...(suggestions.length > 0 ? { suggestions } : {}),
    });
}

function editDistance(left: string, right: string): number {
    const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
    for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
        const current = [leftIndex];
        for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
            const substitution = previous[rightIndex - 1] + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1);
            current[rightIndex] = Math.min(
                previous[rightIndex] + 1,
                current[rightIndex - 1] + 1,
                substitution,
            );
        }
        previous.splice(0, previous.length, ...current);
    }
    return previous[right.length];
}

function suggestProjectIds(projectId: string, records: ProjectSourceRecord[]): string[] {
    const requested = projectId.toLowerCase();
    return records
        .map((record) => {
            const candidate = record.projectId.toLowerCase();
            return {
                projectId: record.projectId,
                distance: editDistance(requested, candidate),
                contained: requested.includes(candidate) || candidate.includes(requested),
            };
        })
        .filter((item) => item.contained || item.distance <= Math.max(2, Math.floor(Math.max(requested.length, item.projectId.length) * 0.3)))
        .sort((left, right) => left.distance - right.distance || left.projectId.localeCompare(right.projectId))
        .slice(0, 3)
        .map((item) => item.projectId);
}

function projectNotRegisteredError(projectId: string, registry: ProjectSourceRegistry): Error {
    const suggestions = suggestProjectIds(projectId, registry.projects);
    const suggestionText = suggestions.length === 1
        ? ` Did you mean "${suggestions[0]}"?`
        : suggestions.length > 1
            ? ` Did you mean one of: ${suggestions.map((item) => `"${item}"`).join(', ')}?`
            : '';
    return projectSourceSemanticError(
        'not_found',
        'project_source_not_registered',
        `Project source is not registered: ${projectId}.${suggestionText}`,
        suggestions,
    );
}

function normalizeProjectId(value: string): string {
    const normalized = value.trim();
    if (!/^[a-z0-9][a-z0-9._:-]{2,127}$/i.test(normalized)) {
        throw projectSourceSemanticError(
            'invalid_arguments',
            'invalid_project_id',
            'projectId must be 3-128 ASCII letters, digits, dots, underscores, colons, or hyphens.',
        );
    }
    return normalized;
}

export function normalizeProjectRelativePath(value: string): string {
    const raw = value.trim();
    const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normalized
        || normalized.includes('\0')
        || path.isAbsolute(raw)
        || path.posix.isAbsolute(normalized)
        || path.win32.isAbsolute(normalized)
        || /^[a-z]:/i.test(normalized)) {
        throw projectSourceSemanticError(
            'invalid_path',
            'invalid_project_relative_path',
            'relativePath must be a non-empty project-relative path.',
        );
    }
    const segments = normalized.split('/');
    if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
        throw projectSourceSemanticError(
            'invalid_path',
            'invalid_project_relative_path',
            'relativePath must not contain empty, current-directory, or parent-directory segments.',
        );
    }
    return segments.join('/');
}

function optionalBlockId(value: string | undefined, field: string): string | undefined {
    const normalized = value?.trim();
    if (!normalized) return undefined;
    if (!/^\d{14}-[a-z0-9]{7}$/.test(normalized)) {
        throw new Error(`${field} must be a stable SiYuan block ID.`);
    }
    return normalized;
}

function emptyRegistry(): ProjectSourceRegistry {
    return { schemaVersion: PROJECT_SOURCE_SCHEMA_VERSION, updatedAt: now(), projects: [] };
}

function isMissingStorageError(error: unknown): boolean {
    return error instanceof Error && /(?:404|not found|does not exist|不存在)/i.test(error.message);
}

function isFileApiErrorEnvelope(value: unknown): value is FileApiErrorEnvelope {
    if (!value || typeof value !== 'object') return false;
    const envelope = value as Partial<FileApiErrorEnvelope>;
    return typeof envelope.code === 'number' && typeof envelope.msg === 'string';
}

function isMissingFileEnvelope(value: unknown): value is FileApiErrorEnvelope {
    return isFileApiErrorEnvelope(value)
        && (value.code === 404 || /not found|does not exist|不存在/i.test(value.msg));
}

async function readRegistry(client: SiYuanClient): Promise<ProjectSourceRegistry> {
    let raw: string;
    try {
        raw = await client.readFile(PROJECT_SOURCE_REGISTRY_PATH);
    } catch (error) {
        if (isMissingStorageError(error)) return emptyRegistry();
        throw error;
    }
    if (!raw.trim()) return emptyRegistry();
    const parsed = JSON.parse(raw) as Partial<ProjectSourceRegistry> | FileApiErrorEnvelope;
    if (isMissingFileEnvelope(parsed)) return emptyRegistry();
    if (isFileApiErrorEnvelope(parsed)) {
        throw new Error(`SiYuan file API error: ${parsed.code} - ${parsed.msg}`);
    }
    if (parsed.schemaVersion !== PROJECT_SOURCE_SCHEMA_VERSION || !Array.isArray(parsed.projects)) {
        throw new Error('Project source registry has an unsupported or invalid schema.');
    }
    return parsed as ProjectSourceRegistry;
}

async function writeRegistry(client: SiYuanClient, registry: ProjectSourceRegistry): Promise<void> {
    registry.updatedAt = now();
    registry.projects.sort((left, right) => left.projectId.localeCompare(right.projectId));
    const normalized = JSON.parse(JSON.stringify(registry)) as ProjectSourceRegistry;
    await client.writeFile(PROJECT_SOURCE_REGISTRY_PATH, `${JSON.stringify(normalized, null, 2)}\n`);
    const readback = await readRegistry(client);
    if (hashWriteState(readback) !== hashWriteState(normalized)) {
        throw new Error('Project source registry readback did not match the requested state.');
    }
}

async function runGit(root: string, args: string[]): Promise<string> {
    const execFileAsync = util.promisify(childProcess.execFile);
    const result = await execFileAsync('git', ['-C', root, ...args], {
        encoding: 'utf8',
        timeout: 10_000,
        maxBuffer: 8 * 1024 * 1024,
    });
    return result.stdout.trim();
}

async function runGitRaw(root: string, args: string[]): Promise<string> {
    const execFileAsync = util.promisify(childProcess.execFile);
    const result = await execFileAsync('git', ['-C', root, ...args], {
        encoding: 'utf8',
        timeout: 10_000,
        maxBuffer: 8 * 1024 * 1024,
    });
    return result.stdout;
}

async function inspectCheckout(root: string, sourceKind: ProjectSourceKind): Promise<{
    checkoutKind: ProjectHostBinding['checkoutKind'];
    revision: string;
    repository?: string;
}> {
    if (sourceKind === 'directory') {
        return { checkoutKind: 'plain-directory', revision: 'directory:unscanned' };
    }
    let topLevel: string;
    try {
        topLevel = await fs.promises.realpath(await runGit(root, ['rev-parse', '--show-toplevel']));
    } catch {
        throw new Error('sourceKind="git" requires workspaceRoot to be a Git checkout root.');
    }
    if (topLevel !== root) throw new Error('workspaceRoot must be the Git checkout root, not a nested directory.');
    const revision = await runGit(root, ['rev-parse', 'HEAD']);
    let repository: string | undefined;
    try {
        repository = await runGit(root, ['config', '--get', 'remote.origin.url']);
    } catch {
        repository = undefined;
    }
    const gitMarker = await fs.promises.lstat(path.join(root, '.git'));
    return {
        checkoutKind: gitMarker.isFile() ? 'git-worktree' : 'git-clone',
        revision,
        ...(repository ? { repository } : {}),
    };
}

function normalizeCoreFiles(values: ProjectCoreFile[] | undefined): ProjectCoreFile[] {
    const seen = new Set<string>();
    return (values ?? []).map((item) => {
        const relativePath = normalizeProjectRelativePath(item.relativePath);
        if (seen.has(relativePath)) throw new Error(`coreFiles contains duplicate path: ${relativePath}`);
        seen.add(relativePath);
        return { relativePath, role: item.role };
    }).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

function normalizeIncludePaths(values: string[] | undefined): string[] {
    return [...new Set((values ?? []).map(normalizeProjectRelativePath))].sort();
}

function normalizeExclusions(values: ProjectExclusionRule[] | undefined): ProjectExclusionRule[] {
    const seen = new Set<string>();
    return (values ?? []).map((item) => {
        const relativePath = normalizeProjectRelativePath(item.relativePath);
        const reason = item.reason.trim();
        if (!reason) throw new Error(`Exclusion ${relativePath} requires a reason.`);
        if (seen.has(relativePath)) throw new Error(`exclusions contains duplicate path: ${relativePath}`);
        seen.add(relativePath);
        return { relativePath, reason };
    }).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

function validateCoverage(sourceKind: ProjectSourceKind, coverage: ProjectSourceCoverage, includePaths: string[]): void {
    if (coverage === 'tracked' && sourceKind !== 'git') {
        throw new Error('coverage="tracked" is only valid for Git project sources.');
    }
    if ((coverage === 'curated' || coverage === 'partial') && includePaths.length === 0) {
        throw new Error(`${coverage} coverage requires at least one includePaths entry.`);
    }
}

const PROTECTED_PATH_SEGMENTS = new Set([
    '.ssh', '.gnupg', '.aws', '.kube', '.config', '.azure', '.codex', '.claude', '.siyuan-sisyphus', 'keychains',
]);

function isProtectedSegment(segment: string): boolean {
    const lower = segment.toLowerCase();
    return PROTECTED_PATH_SEGMENTS.has(lower) || /^\.env(?:\.|$)/u.test(lower)
        || /^(?:\.(?:npmrc|pypirc|netrc)|id_(?:rsa|dsa|ecdsa|ed25519))$/u.test(lower)
        || /\.(?:pem|key|p12|pfx|keychain-db)$/u.test(lower);
}

function isSensitiveProjectPath(relativePath: string): boolean {
    return relativePath.split('/').some(isProtectedSegment) || SENSITIVE_PROJECT_FILE.test(path.posix.basename(relativePath));
}

function isWithin(root: string, candidate: string): boolean {
    const fold = (value: string) => process.platform === 'linux' ? value : value.toLowerCase();
    const relative = path.relative(fold(root), fold(candidate));
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function workspaceDirectories(client: SiYuanClient): Promise<string[]> {
    const configured = process.env.SIYUAN_MCP_WORKSPACE_DIR;
    const workspaces = configured && path.isAbsolute(configured) ? [{ path: configured }]
        : await client.requestRead?.<unknown>('/api/system/getWorkspaces', {}).catch(() => []);
    if (!Array.isArray(workspaces)) return [];
    const directories = workspaces.map(item => item?.path).filter(
        (directory): directory is string => typeof directory === 'string' && path.isAbsolute(directory),
    );
    return Promise.all(directories.map(directory => fs.promises.realpath(directory).catch(() => path.resolve(directory))));
}

async function getProjectWorkspace(client: SiYuanClient, rootInput: string) {
    const deny = () => projectSourceSemanticError('permission_denied', 'access_denied',
        '请选择具体的本地项目目录。系统目录、主目录根、凭证路径和思源工作区数据受到保护。');
    if (!path.isAbsolute(rootInput) || rootInput.startsWith('\\\\') || rootInput.split(/[\\/]/u).includes('..')) throw deny();
    const root = await fs.promises.realpath(rootInput).catch(() => { throw deny(); });
    const segments = root.split(/[\\/]/u).filter(Boolean);
    const normalized = root.replace(/\\/gu, '/').toLowerCase();
    const home = await fs.promises.realpath(os.homedir()).catch(() => os.homedir());
    const topLevel = /^\/(?:system|library|etc|private\/etc|usr|bin|sbin|dev|proc|sys)(?:\/|$)/u;
    const broadRoot = /^\/(?:applications|home|users|private|var|private\/var|tmp|private\/tmp|volumes(?:\/[^/]+)?|mnt)$/u;
    if (root === path.parse(root).root || normalized === home.replace(/\\/gu, '/').toLowerCase()
        || topLevel.test(normalized) || broadRoot.test(normalized)
        || segments.some(isProtectedSegment) || rootInput.split(/[\\/]/u).some(isProtectedSegment)) throw deny();
    if (process.platform === 'win32' && [process.env.SystemRoot, process.env.ProgramData].some(
        directory => directory && path.isAbsolute(directory) && isWithin(path.resolve(directory), root),
    )) throw deny();
    for (const workspace of await workspaceDirectories(client)) {
        const dataPath = path.join(workspace, 'data');
        const data = await fs.promises.realpath(dataPath).catch(() => dataPath);
        if (isWithin(root, dataPath) || isWithin(root, data) || isWithin(data, root)
            || isWithin(path.join(workspace, 'conf'), root)) throw deny();
    }
    const stat = await fs.promises.stat(root);
    if (!stat.isDirectory()) throw deny();
    return { root, device: stat.dev, inode: stat.ino };
}

async function checkWorkspaceAtCommit(client: SiYuanClient, root: string, original: Awaited<ReturnType<typeof getProjectWorkspace>>) {
    const current = await getProjectWorkspace(client, root);
    if (hashWriteState(original) !== hashWriteState(current)) {
        throw projectSourceSemanticError('state_changed', 'project_source_checkout_changed', '项目目录在操作期间变化，未保存。');
    }
}

async function prepareProjectSourceRegistration(
    client: SiYuanClient,
    input: RegisterProjectSourceInput,
    options: ProjectSourceCommitOptions,
) {
    const projectId = normalizeProjectId(input.projectId);
    const workspace = await getProjectWorkspace(client, input.workspaceRoot);
    const workspaceRoot = workspace.root;

    const registry = await readRegistry(client);
    const existing = registry.projects.find((item) => item.projectId === projectId);
    const coverage = input.coverage ?? existing?.coverage ?? (input.sourceKind === 'git' ? 'tracked' : 'complete');
    const includePaths = normalizeIncludePaths(input.includePaths ?? existing?.includePaths);
    validateCoverage(input.sourceKind, coverage, includePaths);
    const checkout = await inspectCheckout(workspaceRoot, input.sourceKind);
    const requestedRepository = input.repository?.trim() || undefined;
    if (requestedRepository && checkout.repository && requestedRepository !== checkout.repository) {
        throw new Error('The requested repository does not match the Git checkout origin.');
    }
    const repository = checkout.repository
        ?? requestedRepository
        ?? (existing?.sourceKind === input.sourceKind ? existing.repository : undefined);
    const hostId = resolveProjectSourceHostId(options.hostId);
    const timestamp = now();
    const coreFiles = normalizeCoreFiles(input.coreFiles ?? existing?.coreFiles);
    const exclusions = normalizeExclusions(input.exclusions ?? existing?.exclusions);
    const portableChanged = Boolean(existing) && hashWriteState({
        sourceKind: existing!.sourceKind,
        repository: existing!.repository,
        coverage: existing!.coverage,
        coreFiles: existing!.coreFiles,
        includePaths: existing!.includePaths,
        exclusions: existing!.exclusions,
    }) !== hashWriteState({
        sourceKind: input.sourceKind,
        repository,
        coverage,
        coreFiles,
        includePaths,
        exclusions,
    });
    const binding: ProjectHostBinding = {
        hostId,
        workspaceRoot,
        checkoutKind: checkout.checkoutKind,
        revision: checkout.revision,
        verifiedAt: timestamp,
        ...(existing?.manifest && !portableChanged ? { registeredAgainstManifestHash: existing.manifest.manifestHash } : {}),
        access: input.access ?? existing?.bindings[hostId]?.access ?? 'read-only',
        status: 'available',
    };
    const record: ProjectSourceRecord = {
        projectId,
        hubBlockId: optionalBlockId(input.hubBlockId, 'hubBlockId') ?? existing?.hubBlockId,
        manifestBlockId: optionalBlockId(input.manifestBlockId, 'manifestBlockId') ?? existing?.manifestBlockId,
        sourceKind: input.sourceKind,
        ...(repository ? { repository } : {}),
        revision: !portableChanged && existing?.manifest ? existing.manifest.revision : checkout.revision,
        coverage,
        coreFiles,
        includePaths,
        exclusions,
        bindings: { ...(existing?.bindings ?? {}), [hostId]: binding },
        ...(!portableChanged && existing?.manifest ? { manifest: existing.manifest } : {}),
        updatedAt: timestamp,
    };
    await options.authorizeAnchors?.([...new Set([existing?.hubBlockId, existing?.manifestBlockId, record.hubBlockId, record.manifestBlockId]
        .filter((id): id is string => Boolean(id)))]);
    const hash = hashWriteState({ existing, hostId, workspace, checkout });
    return { projectId, hostId, record, existing, workspace, checkout, hash };
}

export async function readProjectSourceRegisterState(client: SiYuanClient, input: RegisterProjectSourceInput, options: ProjectSourceCommitOptions = {}) {
    const { projectId, hostId, record, checkout, hash } = await prepareProjectSourceRegistration(client, input, options);
    if (input.scanImmediately !== false) getManifestScanBudget(input);
    return { hash, targetIds: [projectId], summary: {
        projectId, bindingHostId: hostId, sourceKind: record.sourceKind,
        currentRevision: record.sourceKind === 'git' ? checkout.revision : null,
        scanImmediately: input.scanImmediately !== false,
    } };
}

async function saveProjectSourceRecord(client: SiYuanClient, record: ProjectSourceRecord, previous: ProjectSourceRecord | undefined) {
    // 只合并本项目。服务内协调器串行写，重读可发现先到达的外部登记更新。
    const latest = await readRegistry(client);
    const index = latest.projects.findIndex(item => item.projectId === record.projectId);
    if (hashWriteState(latest.projects[index]) !== hashWriteState(previous)) {
        throw projectSourceSemanticError('state_changed', 'project_manifest_registration_changed', '项目源登记在操作期间变化，未保存。');
    }
    if (index < 0) latest.projects.push(record);
    else latest.projects[index] = record;
    await writeRegistry(client, latest);
}

export async function registerProjectSource(client: SiYuanClient, input: RegisterProjectSourceInput, options: ProjectSourceCommitOptions = {}) {
    const { projectId, hostId, record, existing, workspace, checkout, hash } = await prepareProjectSourceRegistration(client, input, options);
    if (options.verifiedStateHash && hash !== options.verifiedStateHash) {
        throw projectSourceSemanticError('state_changed', 'project_source_checkout_changed', '登记凭据与当前项目、目录或工作树不符；未保存。');
    }
    if (input.scanImmediately !== false) {
        const { manifest } = await buildScannedManifest(record, workspace.root, checkout, input);
        applyScannedManifest(record, hostId, workspace.root, manifest);
    }
    await checkWorkspaceAtCommit(client, input.workspaceRoot, workspace);
    if (record.sourceKind === 'git' && await runGit(workspace.root, ['rev-parse', 'HEAD']) !== checkout.revision) {
        throw projectSourceSemanticError('state_changed', 'project_source_revision_changed_during_scan', '操作期间 Git HEAD 变化，未保存。');
    }
    await saveProjectSourceRecord(client, record, existing);
    return {
        projectId,
        hubBlockId: record.hubBlockId,
        manifestBlockId: record.manifestBlockId,
        sourceKind: record.sourceKind,
        repository: record.repository,
        revision: record.revision,
        coverage: record.coverage,
        binding: record.bindings[hostId],
        manifestStatus: record.manifest ? 'available' : 'missing',
        ...(record.manifest && { manifest: summarizeProjectSourceManifest(record.manifest) }),
    };
}

function exclusionFor(relativePath: string, rules: ProjectExclusionRule[]): { reason: string } | undefined {
    if (isSensitiveProjectPath(relativePath)) return { reason: 'sensitive_path' };
    const segments = relativePath.split('/');
    for (const segment of segments) {
        const reason = DEFAULT_EXCLUDED_SEGMENTS[segment];
        if (reason) return { reason };
    }
    const custom = rules.find((rule) => relativePath === rule.relativePath || relativePath.startsWith(`${rule.relativePath}/`));
    return custom ? { reason: custom.reason } : undefined;
}

function ensureWithinRoot(root: string, candidate: string): void {
    const relative = path.relative(root, candidate);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw projectSourceSemanticError(
            'invalid_path',
            'project_path_escape',
            'Resolved project path escapes the registered workspace root.',
        );
    }
}

async function nearestExistingRealPath(candidate: string): Promise<string> {
    let current = candidate;
    while (true) {
        try {
            return await fs.promises.realpath(current);
        } catch (error) {
            if (!(error instanceof Error) || !('code' in error) || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            const parent = path.dirname(current);
            if (parent === current) throw error;
            current = parent;
        }
    }
}

async function inspectBinding(record: ProjectSourceRecord, binding: ProjectHostBinding | undefined) {
    if (!binding) return { status: 'missing' as const, revisionVerified: false };
    let root: string;
    try {
        root = await fs.promises.realpath(binding.workspaceRoot);
        if (!(await fs.promises.stat(root)).isDirectory()) return { status: 'missing' as const, revisionVerified: false };
    } catch {
        return { status: 'missing' as const, revisionVerified: false };
    }
    if (record.sourceKind === 'git') {
        try {
            const currentRevision = await runGit(root, ['rev-parse', 'HEAD']);
            const expectedRevision = record.manifest?.revision ?? binding.revision;
            const status: ProjectSourceStatus = currentRevision === expectedRevision ? 'available' : 'stale';
            return { status, currentRevision, revisionVerified: status === 'available' };
        } catch {
            return { status: 'stale' as const, revisionVerified: false };
        }
    }
    return { status: 'available' as const, currentRevision: binding.revision, revisionVerified: false };
}

async function collectTrackedPaths(root: string): Promise<string[]> {
    const output = await runGitRaw(root, ['ls-files', '-z', '--cached']);
    return output.split('\0').filter(Boolean).map(normalizeProjectRelativePath).sort();
}

// 并发读取元数据，按原顺序消费。目录队列会在消费时追加，预算和清单顺序仍由调用方决定。
async function* scanBatches<T>(paths: string[], size: number, inspect: (item: string) => Promise<T>) {
    let cursor = 0;
    while (cursor < paths.length) {
        const batch = paths.slice(cursor, cursor + size);
        cursor += batch.length;
        yield* await Promise.all(batch.map(inspect));
    }
}

async function collectFilesystemPaths(
    root: string,
    roots: string[],
    exclusionRules: ProjectExclusionRule[],
    maxEntries: number,
    allowMissingRoots: boolean,
): Promise<{ paths: string[]; exclusions: ProjectManifestExclusion[] }> {
    const files: string[] = [];
    const exclusions: ProjectManifestExclusion[] = [];
    const seen = new Set<string>();
    const pending = roots.length > 0 ? [...roots] : [''];
    const scheduled = new Set(pending);
    let visitedEntries = 0;
    const inspectDirectory = async (relativeParent: string) => {
        const absoluteParent = path.join(root, ...relativeParent.split('/').filter(Boolean));
        const parentExclusion = relativeParent ? exclusionFor(relativeParent, exclusionRules) : undefined;
        const skip = (reason: ProjectManifestExclusion['reason'], kind: ProjectManifestExclusion['kind']) =>
            ({ relativeParent, exclusion: { relativePath: relativeParent, reason, kind } });
        if (parentExclusion?.reason === 'sensitive_path') return skip('sensitive_path', 'special');
        let parentStat: fs.Stats;
        try {
            parentStat = await fs.promises.lstat(absoluteParent);
        } catch (error) {
            if (!allowMissingRoots || !relativeParent || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            return skip('missing_from_worktree', 'special');
        }
        if (parentExclusion) {
            return skip(parentExclusion.reason, parentStat.isDirectory() ? 'directory' : parentStat.isSymbolicLink() ? 'symlink' : parentStat.isFile() ? 'file' : 'special');
        }
        if (relativeParent && (!parentStat.isDirectory() || parentStat.isSymbolicLink())) return { relativeParent };
        if (await fs.promises.realpath(absoluteParent) !== absoluteParent) return skip('symlink_not_followed', 'symlink');
        return { relativeParent, entries: await fs.promises.readdir(absoluteParent, { withFileTypes: true }) };
    };
    for await (const item of scanBatches(pending, 4, inspectDirectory)) {
        const { relativeParent } = item;
        if (!('entries' in item)) {
            if (!seen.has(relativeParent)) {
                seen.add(relativeParent);
                if ('exclusion' in item) exclusions.push(item.exclusion);
                else files.push(relativeParent);
            }
            continue;
        }
        const { entries } = item;
        entries.sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of entries) {
            visitedEntries += 1;
            if (visitedEntries > maxEntries) {
                throw new Error(`Project scan exceeds maxEntries=${maxEntries}; narrow includePaths or exclusions before retrying.`);
            }
            const relativePath = relativeParent ? `${relativeParent}/${entry.name}` : entry.name;
            if (seen.has(relativePath)) continue;
            const excluded = exclusionFor(relativePath, exclusionRules);
            if (excluded) {
                seen.add(relativePath);
                exclusions.push({
                    relativePath,
                    reason: excluded.reason,
                    kind: entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : entry.isFile() ? 'file' : 'special',
                });
                continue;
            }
            if (entry.isDirectory() && !entry.isSymbolicLink()) {
                if (!scheduled.has(relativePath)) {
                    scheduled.add(relativePath);
                    pending.push(relativePath);
                }
            } else {
                seen.add(relativePath);
                files.push(relativePath);
            }
        }
    }
    return { paths: files, exclusions };
}

async function hashFile(filePath: string): Promise<string> {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
    return `sha256:${hash.digest('hex')}`;
}

async function hashScannedCoreFile(absolutePath: string, originalStat: fs.Stats, relativePath: string): Promise<string> {
    const sameFile = (current: fs.Stats) => current.isFile() && current.ino === originalStat.ino && current.dev === originalStat.dev
        && current.mtimeMs === originalStat.mtimeMs && current.size === originalStat.size;
    const unchanged = async (current: fs.Stats) => {
        if (!sameFile(current) || await fs.promises.realpath(absolutePath) !== absolutePath) {
            throw projectSourceSemanticError('state_changed', 'project_manifest_registration_changed', `扫描期间核心文件发生变化：${relativePath}`);
        }
    };
    const handle = await fs.promises.open(absolutePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        await unchanged(await handle.stat());
        const hash = crypto.createHash('sha256');
        for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
        await unchanged(await fs.promises.lstat(absolutePath));
        return `sha256:${hash.digest('hex')}`;
    } finally {
        await handle.close();
    }
}

function sourceFileType(relativePath: string): string {
    const extension = path.posix.extname(relativePath).toLowerCase();
    return extension ? extension.slice(1) : 'no_extension';
}

async function getScanBinding(client: SiYuanClient, record: ProjectSourceRecord, hostId: string) {
    const binding = record.bindings[hostId];
    if (!binding) {
        throw projectSourceSemanticError(
            'not_found',
            'project_source_binding_missing',
            `当前宿主没有项目源绑定：${record.projectId}。请核对工作树后登记。`,
        );
    }
    const workspace = await getProjectWorkspace(client, binding.workspaceRoot);
    const { root } = workspace;
    const checkout = await inspectCheckout(root, record.sourceKind);
    if (record.sourceKind === 'git' && record.repository && checkout.repository !== record.repository) {
        throw projectSourceSemanticError('state_changed', 'project_source_checkout_changed', '当前工作树的 Git 来源与登记不一致；未刷新清单。');
    }
    const manifest = record.manifest;
    const confirmedRebind = manifest && binding.revision === checkout.revision
        && binding.registeredAgainstManifestHash === manifest.manifestHash;
    if (record.sourceKind === 'git' && manifest && manifest.revision !== checkout.revision && !confirmedRebind) {
        try {
            await runGit(root, ['merge-base', '--is-ancestor', manifest.revision, checkout.revision]);
        } catch {
            throw projectSourceSemanticError(
                'state_changed', 'project_manifest_revision_not_forward',
                `当前工作树 ${checkout.revision.slice(0, 12)} 无法证实接续清单 ${manifest.revision.slice(0, 12)}。请先核对工作树；如确需切换历史，明确重新登记后再扫描。`,
            );
        }
    }
    return { workspace, checkout };
}

async function prepareManifestScan(client: SiYuanClient, input: ScanProjectManifestInput, options: ProjectSourceCommitOptions) {
    const projectId = normalizeProjectId(input.projectId);
    const hostId = resolveProjectSourceHostId(options.hostId);
    const registry = await readRegistry(client);
    const record = registry.projects.find(item => item.projectId === projectId);
    if (!record) throw projectNotRegisteredError(projectId, registry);
    const { workspace, checkout } = await getScanBinding(client, record, hostId);
    await options.authorizeAnchors?.([record.hubBlockId, record.manifestBlockId].filter((id): id is string => Boolean(id)));
    const hash = hashWriteState({ record, hostId, workspace, checkout });
    return { projectId, hostId, record, workspace, checkout, hash };
}

export async function readProjectManifestScanState(client: SiYuanClient, input: ScanProjectManifestInput, options: ProjectSourceCommitOptions = {}) {
    getManifestScanBudget(input);
    const { projectId, hostId, record, checkout, hash } = await prepareManifestScan(client, input, options);
    return {
        hash,
        targetIds: [projectId],
        summary: {
            projectId, bindingHostId: hostId, sourceKind: record.sourceKind,
            currentRevision: record.sourceKind === 'git' ? checkout.revision : null,
            manifestRevision: record.manifest?.revision ?? null,
        },
    };
}

function getManifestScanBudget(input: ManifestScanBudget) {
    const maxEntries = input.maxEntries ?? DEFAULT_MAX_ENTRIES;
    const maxHashBytes = input.maxHashBytes ?? DEFAULT_MAX_HASH_BYTES;
    const maxTotalHashBytes = input.maxTotalHashBytes ?? DEFAULT_MAX_TOTAL_HASH_BYTES;
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_ALLOWED_ENTRIES) {
        throw new Error(`maxEntries must be between 1 and ${MAX_ALLOWED_ENTRIES}.`);
    }
    if (!Number.isSafeInteger(maxHashBytes) || maxHashBytes < 1 || maxHashBytes > MAX_ALLOWED_HASH_BYTES) {
        throw new Error(`maxHashBytes must be between 1 and ${MAX_ALLOWED_HASH_BYTES}.`);
    }
    if (!Number.isSafeInteger(maxTotalHashBytes) || maxTotalHashBytes < 1 || maxTotalHashBytes > MAX_ALLOWED_TOTAL_HASH_BYTES) {
        throw new Error(`maxTotalHashBytes must be between 1 and ${MAX_ALLOWED_TOTAL_HASH_BYTES}.`);
    }
    return { maxEntries, maxHashBytes, maxTotalHashBytes };
}

async function buildScannedManifest(
    record: ProjectSourceRecord,
    root: string,
    checkout: Awaited<ReturnType<typeof inspectCheckout>>,
    input: ManifestScanBudget,
    deltaOnly = false,
) {
    const { maxEntries, maxHashBytes, maxTotalHashBytes } = getManifestScanBudget(input);
    const collected = record.coverage === 'tracked'
        ? { paths: await collectTrackedPaths(root), exclusions: [] as ProjectManifestExclusion[] }
        : await collectFilesystemPaths(root, record.coverage === 'complete' ? [] : record.includePaths, record.exclusions, maxEntries, deltaOnly);
    const candidatePaths = collected.paths;
    if (candidatePaths.length + collected.exclusions.length > maxEntries) {
        throw new Error(`Project manifest exceeds maxEntries=${maxEntries}; narrow includePaths or exclusions before retrying.`);
    }
    const coreRoles = new Map(record.coreFiles.map((item) => [item.relativePath, item.role]));
    const observedCore = new Set<string>();
    const entries: ProjectManifestEntry[] = [];
    const exclusions: ProjectManifestExclusion[] = [...collected.exclusions];
    let hashBytesRead = 0;
    if (exclusions.length > maxEntries) {
        throw new Error(`Project manifest exceeds maxEntries=${maxEntries}; narrow includePaths or exclusions before retrying.`);
    }

    const inspectFile = async (relativePathValue: string) => {
        const relativePath = normalizeProjectRelativePath(relativePathValue);
        const excluded = exclusionFor(relativePath, record.exclusions);
        const skip = (reason: ProjectManifestExclusion['reason'], kind: ProjectManifestExclusion['kind']) =>
            ({ exclusion: { relativePath, reason, kind } });
        if (excluded?.reason === 'sensitive_path') return skip('sensitive_path', 'special');
        const absolutePath = path.join(root, ...relativePath.split('/'));
        ensureWithinRoot(root, absolutePath);
        try {
            const parent = path.dirname(absolutePath);
            if (await fs.promises.realpath(parent) !== parent) return skip('symlink_not_followed', 'symlink');
            return { relativePath, excluded, absolutePath, stat: await fs.promises.lstat(absolutePath) };
        } catch (error) {
            if (!(error instanceof Error) || !('code' in error) || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            return skip('missing_from_worktree', 'special');
        }
    };
    for await (const item of scanBatches(candidatePaths, 16, inspectFile)) {
        if ('exclusion' in item) {
            if (entries.length + exclusions.length >= maxEntries) {
                throw new Error(`Project manifest exceeds maxEntries=${maxEntries}; narrow includePaths or exclusions before retrying.`);
            }
            exclusions.push(item.exclusion);
            continue;
        }
        const { relativePath, excluded, absolutePath, stat } = item;
        if (excluded) {
            const parentExcluded = exclusions.some((item) => relativePath.startsWith(`${item.relativePath}/`));
            if (!parentExcluded) {
                if (entries.length + exclusions.length >= maxEntries) {
                    throw new Error(`Project manifest exceeds maxEntries=${maxEntries}; narrow includePaths or exclusions before retrying.`);
                }
                exclusions.push({
                    relativePath,
                    reason: excluded.reason,
                    kind: stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'symlink' : stat.isFile() ? 'file' : 'special',
                });
            }
            continue;
        }
        if (stat.isDirectory()) continue;
        if (stat.isSymbolicLink()) {
            if (entries.length + exclusions.length >= maxEntries) {
                throw new Error(`Project manifest exceeds maxEntries=${maxEntries}; narrow includePaths or exclusions before retrying.`);
            }
            exclusions.push({ relativePath, reason: 'symlink_not_followed', kind: 'symlink' });
            continue;
        }
        if (!stat.isFile()) {
            if (entries.length + exclusions.length >= maxEntries) {
                throw new Error(`Project manifest exceeds maxEntries=${maxEntries}; narrow includePaths or exclusions before retrying.`);
            }
            exclusions.push({ relativePath, reason: 'special_file_not_supported', kind: 'special' });
            continue;
        }
        if (entries.length + exclusions.length >= maxEntries) {
            throw new Error(`Project manifest exceeds maxEntries=${maxEntries}; narrow includePaths or exclusions before retrying.`);
        }
        const role = coreRoles.get(relativePath);
        if (role) observedCore.add(relativePath);
        let hashFields: Pick<ProjectManifestEntry, 'hash' | 'hashStatus'> = {};
        if (role) {
            if (stat.size > maxHashBytes) {
                hashFields = { hashStatus: 'skipped_too_large' };
            } else if (hashBytesRead + stat.size > maxTotalHashBytes) {
                hashFields = { hashStatus: 'skipped_total_budget' };
            } else {
                hashFields = { hash: await hashScannedCoreFile(absolutePath, stat, relativePath) };
                hashBytesRead += stat.size;
            }
        }
        entries.push({
            relativePath,
            tier: role ? 'A' : 'B',
            ...(role ? { role, ...hashFields } : {}),
            type: sourceFileType(relativePath),
            size: stat.size,
            modifiedAt: new Date(stat.mtimeMs).toISOString(),
            sourceRevision: checkout.revision,
        });
    }
    entries.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    exclusions.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    const missingCore = record.coreFiles.map((item) => item.relativePath).filter((item) => !observedCore.has(item));
    const counts = {
        a: entries.filter((item) => item.tier === 'A').length,
        b: entries.filter((item) => item.tier === 'B').length,
        c: exclusions.length,
    };
    const directoryRevision = `directory:${hashWriteState({ entries, exclusions, missingCore }).replace(/^sha256:v1:/, '')}`;
    const revision = record.sourceKind === 'git' ? checkout.revision : directoryRevision;
    const stableManifestCore = {
        coverage: record.coverage,
        revision,
        counts,
        entries: entries.map((entry) => ({ ...entry, sourceRevision: revision })),
        exclusions,
        missingCore,
        truncated: false as const,
    };
    const manifest: ProjectSourceManifest = {
        generatedAt: now(),
        ...stableManifestCore,
        manifestHash: hashWriteState(stableManifestCore),
    };
    return { manifest, hashBytesRead, maxTotalHashBytes };
}

/** 只在已获授权的登记范围内复用清单扫描。新增文件只取元数据，不保存扫描结果。 */
export async function readProjectSourceDelta(client: SiYuanClient, record: ProjectSourceRecord, options: ProjectSourceRuntimeOptions = {}) {
    const hostId = resolveProjectSourceHostId(options.hostId);
    const baseline = record.manifest;
    const binding = record.bindings[hostId];
    if (!baseline || baseline.coverage !== record.coverage || !binding || binding.status !== 'available' || !PROJECT_SOURCE_KINDS.includes(record.sourceKind)
        || !PROJECT_SOURCE_COVERAGES.includes(record.coverage) || !PROJECT_SOURCE_ACCESSES.includes(binding.access)) {
        throw new Error('无法确认登记范围或本机绑定。');
    }
    const includePaths = normalizeIncludePaths(record.includePaths);
    validateCoverage(record.sourceKind, record.coverage, includePaths);
    const { workspace, checkout } = await getScanBinding(client, record, hostId);
    if (workspace.root !== binding.workspaceRoot) {
        throw new Error('项目目录或版本已变化。');
    }
    const previous = new Map(baseline.entries.map(item => [normalizeProjectRelativePath(item.relativePath), item]));
    const coreFiles = record.coreFiles.filter(item => previous.get(item.relativePath)?.hash);
    const { manifest, hashBytesRead } = await buildScannedManifest({ ...record, includePaths, coreFiles }, workspace.root, checkout, {}, true);
    await checkWorkspaceAtCommit(client, binding.workspaceRoot, workspace);
    const state = await readProjectSourceState(client, record.projectId, { hostId });
    if (state.bindingStatus !== 'available' || state.stateHash !== hashWriteState(record)) throw new Error('扫描期间登记或版本已变化。');

    const added: string[] = [], modified: string[] = [], missing: string[] = [], unverified: string[] = [];
    const metadataOnly: string[] = [];
    let hashCompared = 0;
    for (const current of manifest.entries) {
        const name = current.relativePath;
        const old = previous.get(name);
        previous.delete(name);
        if (!old) added.push(name);
        else if (old.hash && current.hash) {
            hashCompared++;
            if (old.hash !== current.hash) modified.push(name);
        } else {
            if (old.tier === 'A') unverified.push(name);
            if (old.size !== current.size || old.modifiedAt !== current.modifiedAt) {
                metadataOnly.push(name);
                modified.push(name);
            }
        }
    }
    const excluded = new Map(manifest.exclusions.map(item => [item.relativePath, item.reason]));
    for (const name of previous.keys()) {
        if (exclusionFor(name, record.exclusions)) continue;
        let parent = name;
        while (parent !== '.' && !excluded.has(parent)) parent = path.posix.dirname(parent);
        // 被符号链接替换或从 Git 索引移出的路径，不能仅因扫描未列出就断言已删除。
        if (excluded.get(parent) === 'missing_from_worktree' || (parent === '.' && record.coverage !== 'tracked')) missing.push(name);
        else unverified.push(name);
    }
    const registered = new Set(record.coreFiles.map(item => item.relativePath));
    return { coverage: record.coverage, added, modified, missing, unregistered: added.filter(name => !registered.has(name)),
        metadataOnly, unverified, hashCompared, metadataCompared: manifest.entries.length - added.length - hashCompared,
        hashBytesRead, contentRead: false, partial: unverified.length > 0,
        basis: '仅对清单中有指纹的核心文件比较哈希。metadataOnly 列出仅凭大小或修改时间判断的变化，元数据未变不代表内容一致。' };
}

function applyScannedManifest(record: ProjectSourceRecord, hostId: string, root: string, manifest: ProjectSourceManifest) {
    const { registeredAgainstManifestHash: _usedPermission, ...binding } = record.bindings[hostId];
    record.revision = manifest.revision;
    record.manifest = manifest;
    record.updatedAt = now();
    record.bindings[hostId] = { ...binding, workspaceRoot: root, revision: manifest.revision, verifiedAt: now(), status: 'available' };
}

function summarizeProjectSourceManifest(manifest: ProjectSourceManifest) {
    const coreFiles = manifest.entries.filter(entry => entry.tier === 'A');
    return {
        coverage: manifest.coverage,
        revision: manifest.revision,
        manifestHash: manifest.manifestHash,
        counts: manifest.counts,
        coreFiles,
        exclusions: manifest.exclusions,
        missingCore: manifest.missingCore,
        hashCoverageComplete: coreFiles.every(entry => Boolean(entry.hash)),
    };
}

export async function scanProjectManifest(client: SiYuanClient, input: ScanProjectManifestInput, options: ProjectSourceCommitOptions = {}) {
    const { projectId, hostId, record, workspace, checkout, hash } = await prepareManifestScan(client, input, options);
    if (options.verifiedStateHash && hash !== options.verifiedStateHash) {
        throw projectSourceSemanticError('state_changed', 'project_source_checkout_changed', '预检后项目源或 Git HEAD 已变化；未刷新清单，请重新预检。');
    }
    const { manifest, hashBytesRead, maxTotalHashBytes } = await buildScannedManifest(record, workspace.root, checkout, input);
    await checkWorkspaceAtCommit(client, record.bindings[hostId].workspaceRoot, workspace);
    if (record.sourceKind === 'git' && await runGit(workspace.root, ['rev-parse', 'HEAD']) !== checkout.revision) {
        throw projectSourceSemanticError('state_changed', 'project_source_revision_changed_during_scan', '扫描期间 Git HEAD 发生变化，未刷新清单，请重新预检。');
    }
    const next = { ...record, bindings: { ...record.bindings } };
    applyScannedManifest(next, hostId, workspace.root, manifest);
    await saveProjectSourceRecord(client, next, record);
    return { projectId, ...summarizeProjectSourceManifest(manifest), hashBytesRead, maxTotalHashBytes, contentRead: false };
}

export async function resolveProjectSource(
    client: SiYuanClient,
    input: ResolveProjectSourceInput,
    options: ProjectSourceCommitOptions = {},
) {
    const projectId = normalizeProjectId(input.projectId);
    const relativePath = normalizeProjectRelativePath(input.relativePath);
    const hostId = resolveProjectSourceHostId(options.hostId);
    const registry = await readRegistry(client);
    const record = registry.projects.find((item) => item.projectId === projectId);
    if (!record) throw projectNotRegisteredError(projectId, registry);
    const binding = record.bindings[hostId];
    if (!binding) {
        throw projectSourceSemanticError(
            'not_found',
            'project_source_binding_missing',
            `Project source has no binding for the current host: ${projectId}`,
        );
    }
    await options.authorizeAnchors?.([record.hubBlockId, record.manifestBlockId].filter((id): id is string => Boolean(id)));
    if (isSensitiveProjectPath(relativePath)) {
        throw projectSourceSemanticError('permission_denied', 'access_denied', '无法解析受保护的凭证或配置路径。');
    }
    const { root } = await getProjectWorkspace(client, binding.workspaceRoot);
    const candidate = path.join(root, ...relativePath.split('/'));
    ensureWithinRoot(root, candidate);
    const nearestReal = await nearestExistingRealPath(candidate);
    ensureWithinRoot(root, nearestReal);
    if (isSensitiveProjectPath(path.relative(root, nearestReal).split(path.sep).join('/'))) {
        throw projectSourceSemanticError('permission_denied', 'access_denied', '无法解析受保护的凭证或配置路径。');
    }
    let exists = false;
    let pathType: 'file' | 'directory' | 'symlink' | 'missing' = 'missing';
    try {
        const stat = await fs.promises.lstat(candidate);
        exists = true;
        pathType = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'missing';
        const real = await fs.promises.realpath(candidate);
        ensureWithinRoot(root, real);
    } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const entry = record.manifest?.entries.find((item) => item.relativePath === relativePath);
    const bindingState = await inspectBinding(record, binding);
    return {
        projectId,
        relativePath,
        resolvedPath: candidate,
        bindingStatus: bindingState.status,
        currentRevision: bindingState.currentRevision,
        manifestRevision: record.manifest?.revision,
        revisionVerified: bindingState.revisionVerified && bindingState.currentRevision === record.manifest?.revision,
        listed: Boolean(entry),
        exists,
        pathType,
        withinRoot: true,
        contentRead: false,
        ...(entry ? { entry } : {}),
    };
}

function projectSourceReadReason(relativePath: string): 'sensitive_path' | 'binary_file' | undefined {
    const basename = path.posix.basename(relativePath);
    if (SENSITIVE_PROJECT_FILE.test(basename)) return 'sensitive_path';
    const extension = path.posix.extname(basename).toLowerCase();
    if (extension) return PROJECT_TEXT_EXTENSIONS.has(extension) ? undefined : 'binary_file';
    return PROJECT_TEXT_BASENAMES.has(basename.toLowerCase()) ? undefined : 'binary_file';
}

async function hashProjectFileForMetadata(filePath: string, stat: fs.Stats): Promise<{
    hash?: string;
    hashSource?: 'current';
    hashStatus?: 'skipped_too_large';
}> {
    if (stat.size > MAX_PROJECT_METADATA_HASH_BYTES) return { hashStatus: 'skipped_too_large' };
    const hash = await hashFile(filePath);
    const afterHash = await fs.promises.stat(filePath);
    if (afterHash.dev !== stat.dev
        || afterHash.ino !== stat.ino
        || afterHash.size !== stat.size
        || afterHash.mtimeMs !== stat.mtimeMs) {
        throw new Error('Project source changed while hashing metadata.');
    }
    return { hash, hashSource: 'current' };
}

async function verifyProjectPathRevision(
    record: ProjectSourceRecord,
    root: string,
    relativePath: string,
    projectRevisionVerified: boolean,
): Promise<boolean> {
    if (!projectRevisionVerified || record.sourceKind !== 'git') return false;
    try {
        return (await runGitRaw(root, [
            'status', '--porcelain=v1', '--untracked-files=all', '--', relativePath,
        ])).trim() === '';
    } catch {
        return false;
    }
}

function validReadWindow(input: ReadProjectSourceInput): { offset: number; limit: number } {
    const offset = input.offset ?? 0;
    const limit = input.limit ?? DEFAULT_PROJECT_TEXT_CHARS;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer.');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PROJECT_TEXT_CHARS) {
        throw new Error(`limit must be between 1 and ${MAX_PROJECT_TEXT_CHARS}.`);
    }
    return { offset, limit };
}

export async function readProjectSource(
    client: SiYuanClient,
    input: ReadProjectSourceInput,
    options: ProjectSourceRuntimeOptions & {
        authorizeAnchors?: (ids: string[]) => Promise<void>;
        verification?: { range?: { startLine: number; endLine: number } };
    } = {},
) {
    const projectId = normalizeProjectId(input.projectId);
    const relativePath = normalizeProjectRelativePath(input.relativePath);
    const { offset, limit } = validReadWindow(input);
    const hostId = resolveProjectSourceHostId(options.hostId);
    const registry = await readRegistry(client);
    const record = registry.projects.find((item) => item.projectId === projectId);
    if (!record) throw projectNotRegisteredError(projectId, registry);
    if (options.authorizeAnchors) {
        await options.authorizeAnchors([record.hubBlockId, record.manifestBlockId].filter(id => id !== undefined));
    }
    const binding = record.bindings[hostId];
    if (!binding) {
        throw projectSourceSemanticError(
            'not_found',
            'project_source_binding_missing',
            `Project source has no binding for the current host: ${projectId}`,
        );
    }
    const entry = record.manifest?.entries.find((item) => item.relativePath === relativePath);
    const bindingState = await inspectBinding(record, binding);
    const revisionVerified = bindingState.revisionVerified
        && Boolean(record.manifest)
        && bindingState.currentRevision === record.manifest?.revision;
    const base = {
        projectId,
        relativePath,
        bindingStatus: bindingState.status,
        currentRevision: bindingState.currentRevision,
        manifestRevision: record.manifest?.revision,
        revisionVerified,
        listed: Boolean(entry),
        readable: false,
        contentRead: false,
        ...(entry ? {
            entry: {
                tier: entry.tier,
                role: entry.role,
                type: entry.type,
                size: entry.size,
                modifiedAt: entry.modifiedAt,
                sourceRevision: entry.sourceRevision,
            },
            ...(entry.hash ? { hash: entry.hash, hashSource: 'manifest' as const } : {}),
            ...(entry.hashStatus ? { hashStatus: entry.hashStatus } : {}),
        } : {}),
    };
    if (isSensitiveProjectPath(relativePath)) return { ...base, reason: 'sensitive_path' as const };
    if (!entry) return { ...base, reason: 'not_listed' as const };
    if (bindingState.status !== 'available') return { ...base, reason: 'binding_not_available' as const };

    const { root } = await getProjectWorkspace(client, binding.workspaceRoot);
    const candidate = path.join(root, ...relativePath.split('/'));
    ensureWithinRoot(root, candidate);
    const nearestReal = await nearestExistingRealPath(candidate);
    ensureWithinRoot(root, nearestReal);
    let stat: fs.Stats;
    try {
        stat = await fs.promises.lstat(candidate);
    } catch (error) {
        if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
            return { ...base, reason: 'missing' as const };
        }
        throw error;
    }
    if (stat.isSymbolicLink()) {
        const real = await fs.promises.realpath(candidate);
        ensureWithinRoot(root, real);
        return { ...base, reason: 'symlink_not_readable' as const };
    }
    if (!stat.isFile()) return { ...base, reason: 'not_regular_file' as const };
    const realCandidate = await fs.promises.realpath(candidate);
    ensureWithinRoot(root, realCandidate);
    if (realCandidate !== candidate) return { ...base, reason: 'symlink_not_readable' as const };
    const pathRevisionVerified = await verifyProjectPathRevision(
        record,
        root,
        relativePath,
        revisionVerified,
    );

    const metadata = {
        size: stat.size,
        modifiedAt: new Date(stat.mtimeMs).toISOString(),
    };
    const policyReason = projectSourceReadReason(relativePath);
    if (policyReason === 'sensitive_path') {
        return { ...base, ...metadata, revisionVerified: pathRevisionVerified, reason: policyReason };
    }
    if (policyReason === 'binary_file') {
        return {
            ...base,
            ...metadata,
            revisionVerified: pathRevisionVerified,
            ...(!options.verification && await hashProjectFileForMetadata(realCandidate, stat)),
            reason: policyReason,
        };
    }
    if (stat.size > MAX_PROJECT_TEXT_BYTES) {
        return {
            ...base,
            ...metadata,
            revisionVerified: pathRevisionVerified,
            ...(!options.verification && await hashProjectFileForMetadata(realCandidate, stat)),
            reason: 'file_too_large' as const,
            maxReadableBytes: MAX_PROJECT_TEXT_BYTES,
        };
    }

    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    const handle = await fs.promises.open(realCandidate, fs.constants.O_RDONLY | noFollow);
    let bytes: Buffer;
    try {
        const opened = await handle.stat();
        if (!opened.isFile()) return { ...base, ...metadata, reason: 'not_regular_file' as const };
        if (opened.dev !== stat.dev
            || opened.ino !== stat.ino
            || opened.size !== stat.size
            || opened.mtimeMs !== stat.mtimeMs) {
            throw new Error(`Project source changed before reading: ${relativePath}`);
        }
        bytes = await handle.readFile();
        const afterRead = await handle.stat();
        if (afterRead.dev !== opened.dev
            || afterRead.ino !== opened.ino
            || afterRead.size !== opened.size
            || afterRead.mtimeMs !== opened.mtimeMs) {
            throw new Error(`Project source changed while reading: ${relativePath}`);
        }
        const finalRealCandidate = await fs.promises.realpath(candidate);
        ensureWithinRoot(root, finalRealCandidate);
        if (finalRealCandidate !== realCandidate) {
            throw new Error(`Project source path changed while reading: ${relativePath}`);
        }
    } finally {
        await handle.close();
    }

    const currentHash = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
    let decoded: string;
    try {
        decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return {
            ...base,
            ...metadata,
            revisionVerified: pathRevisionVerified,
            hash: currentHash,
            hashSource: 'current' as const,
            contentHashVerified: Boolean(entry.hash) && entry.hash === currentHash,
            reason: 'binary_file' as const,
        };
    }
    const redacted = redactText(decoded);
    const range = options.verification?.range;
    let evidenceWindow: { excerpt: string; context: string; sha256: string } | undefined;
    if (range && !redacted.redacted) {
        const lines = decoded.split(/\r?\n/u);
        if (range.startLine >= 1 && range.endLine >= range.startLine && range.endLine <= lines.length) {
            const start = range.startLine - 1;
            const stop = range.endLine;
            let left = start;
            let right = stop;
            while (left > 0 && lines[left - 1].trim()) left--;
            while (left > 0 && !lines[left - 1].trim()) left--;
            while (left > 0 && lines[left - 1].trim()) left--;
            while (right < lines.length && lines[right].trim()) right++;
            while (right < lines.length && !lines[right].trim()) right++;
            while (right < lines.length && lines[right].trim()) right++;
            const excerpt = lines.slice(start, stop).join('\n');
            evidenceWindow = {
                excerpt, context: lines.slice(left, right).join('\n'),
                sha256: 'sha256:' + crypto.createHash('sha256').update(excerpt).digest('hex'),
            };
        }
    }
    const totalChars = redacted.content.length;
    const content = redacted.content.slice(offset, offset + limit);
    const nextOffset = offset + content.length;
    const truncated = nextOffset < totalChars;
    return {
        ...base,
        ...metadata,
        readable: true,
        contentRead: true,
        revisionVerified: pathRevisionVerified && (!entry.hash || entry.hash === currentHash),
        contentHashVerified: Boolean(entry.hash) && entry.hash === currentHash,
        hash: currentHash,
        hashSource: 'current' as const,
        encoding: 'utf-8' as const,
        redacted: redacted.redacted,
        format: redacted.format,
        offset,
        limit,
        returnedChars: content.length,
        totalChars,
        truncated,
        ...(truncated ? { nextOffset } : {}),
        content,
        ...(options.verification && { verifiedAbsolutePath: realCandidate }),
        ...(evidenceWindow && { evidenceWindow }),
    };
}

/** 只对当前宿主登记在其他项目清单中的文本产物核验，不返回正文。 */
export async function readExternalProjectArtifact(
    client: SiYuanClient, ownerProjectId: string, absolutePath: string, authorizeAnchors: (ids: string[]) => Promise<void>,
) {
    if (!path.isAbsolute(absolutePath) || path.normalize(absolutePath) !== absolutePath || absolutePath.startsWith('\\\\')) {
        throw new Error('跨项目产物须提供规范的本机绝对文件路径。');
    }
    const hostId = resolveProjectSourceHostId();
    const { projects } = await readRegistry(client);
    const candidates = projects.flatMap(record => {
        const binding = record.bindings[hostId];
        if (record.projectId === ownerProjectId || !binding || !isWithin(binding.workspaceRoot, absolutePath)) return [];
        const relativePath = path.relative(binding.workspaceRoot, absolutePath).split(path.sep).join('/');
        if (!relativePath || !record.manifest?.entries.some(entry => entry.relativePath === relativePath)) return [];
        return [{ projectId: record.projectId, relativePath }];
    });
    for (const candidate of candidates) {
        try {
            const result = await readProjectSource(client, { ...candidate, limit: 1 }, { hostId, authorizeAnchors, verification: {} });
            if (result.contentRead && result.hashSource === 'current') return { ...candidate, hash: result.hash };
        } catch {
            // 不泄露不可读绑定，更不绕开既有路径保护。
        }
    }
    throw new Error('跨项目产物不可核验：需在本机其他已登记且可读的项目清单中。');
}

export async function listProjectSources(
    client: SiYuanClient,
    input: ListProjectSourcesInput,
    options: ProjectSourceRuntimeOptions = {},
) {
    const hostId = resolveProjectSourceHostId(options.hostId);
    const page = input.page ?? 1;
    const pageSize = input.pageSize ?? 20;
    if (!Number.isSafeInteger(page) || page < 1) throw new Error('page must be a positive integer.');
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new Error('pageSize must be between 1 and 100.');
    const query = input.query?.trim().toLowerCase() ?? '';
    const registry = await readRegistry(client);
    const hubIds = registry.projects.map((record) => record.hubBlockId).filter((id): id is string => Boolean(id));
    const hubNames = new Map<string, string>();
    if (hubIds.length > 0) {
        const ids = hubIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(',');
        const rows = await searchApi.querySQL(client, `SELECT id, content, hpath FROM blocks WHERE id IN (${ids}) LIMIT ${hubIds.length}`);
        for (const row of rows) {
            if (!row || typeof row !== 'object') continue;
            const item = row as Record<string, unknown>;
            if (typeof item.id !== 'string') continue;
            const pathParts = typeof item.hpath === 'string' ? item.hpath.split('/').filter(Boolean) : [];
            const content = typeof item.content === 'string' ? item.content.trim() : '';
            const genericHubTitle = /^(?:00\s*)?(?:项目)?知识中枢$/u.test(content);
            const name = genericHubTitle && pathParts.length > 1
                ? pathParts.at(-2) || content
                : content || pathParts.at(-1) || '';
            if (name) hubNames.set(item.id, name);
        }
    }
    const values = [];
    for (const record of registry.projects) {
        const displayName = record.hubBlockId ? hubNames.get(record.hubBlockId) : undefined;
        if (query && ![record.projectId, displayName, record.repository, record.hubBlockId, record.manifestBlockId]
            .filter(Boolean).some((value) => value!.toLowerCase().includes(query))) continue;
        const binding = record.bindings[hostId];
        const inspected = await inspectBinding(record, binding);
        if (input.status && inspected.status !== input.status) continue;
        values.push({
            projectId: record.projectId,
            displayName,
            hubBlockId: record.hubBlockId,
            manifestBlockId: record.manifestBlockId,
            sourceKind: record.sourceKind,
            repository: record.repository,
            revision: record.revision,
            coverage: record.coverage,
            binding: {
                hostId,
                status: inspected.status,
                checkoutKind: binding?.checkoutKind,
                access: binding?.access,
                currentRevision: inspected.currentRevision,
                revisionVerified: inspected.revisionVerified,
            },
            manifest: record.manifest ? {
                revision: record.manifest.revision,
                manifestHash: record.manifest.manifestHash,
                counts: record.manifest.counts,
                missingCore: record.manifest.missingCore,
                generatedAt: record.manifest.generatedAt,
            } : { status: 'missing' },
        });
    }
    values.sort((left, right) => left.projectId.localeCompare(right.projectId));
    const offset = (page - 1) * pageSize;
    const data = values.slice(offset, offset + pageSize);
    const pageCount = values.length === 0 ? 0 : Math.ceil(values.length / pageSize);
    return {
        data,
        total: values.length,
        page,
        pageSize,
        pageCount,
        hasNextPage: page < pageCount,
        localPathsIncluded: false,
    };
}

export type ProjectSourceCwdMatch =
    | {
        matched: false;
        reason: 'cwd_unavailable_on_binding_host' | 'no_registered_project_for_cwd' | 'ambiguous_project_for_cwd';
        bindingHostMatched: boolean;
        candidates?: ProjectSourceRecord[];
    }
    | {
        matched: true;
        record: ProjectSourceRecord;
        binding: ProjectHostBinding;
        bindingStatus: ProjectSourceStatus;
        matchType: 'exact' | 'descendant';
    };

/**
 * project.snapshot 与 file.identify_project 共用的 cwd 匹配实现。
 * 返回值供服务端内部继续读取登记项；任何工具响应都必须另行裁剪本地路径。
 */
export async function matchProjectSourceByCwd(
    client: SiYuanClient,
    input: IdentifyProjectInput,
    options: ProjectSourceRuntimeOptions = {},
): Promise<ProjectSourceCwdMatch> {
    if (!path.isAbsolute(input.cwd)) {
        throw projectSourceSemanticError(
            'invalid_arguments',
            'cwd_must_be_absolute',
            'cwd must be an absolute directory path supplied by the Agent host.',
        );
    }

    let cwd: string;
    try {
        cwd = await fs.promises.realpath(input.cwd);
        if (!(await fs.promises.stat(cwd)).isDirectory()) {
            throw projectSourceSemanticError(
                'invalid_path',
                'cwd_not_directory',
                'cwd must identify a directory on the current binding host.',
            );
        }
    } catch (error) {
        if (error instanceof Error && error.name === 'ProjectSourceError') throw error;
        return {
            matched: false,
            reason: 'cwd_unavailable_on_binding_host',
            bindingHostMatched: false,
        };
    }

    const hostId = resolveProjectSourceHostId(options.hostId);
    const registry = await readRegistry(client);
    const matches: Array<{
        record: ProjectSourceRecord;
        binding: ProjectHostBinding;
        root: string;
        matchType: 'exact' | 'descendant';
    }> = [];

    for (const record of registry.projects) {
        const binding = record.bindings[hostId];
        if (!binding) continue;
        let root: string;
        try {
            root = await fs.promises.realpath(binding.workspaceRoot);
            if (!(await fs.promises.stat(root)).isDirectory()) continue;
        } catch {
            continue;
        }
        const relative = path.relative(root, cwd);
        if (relative === '') {
            matches.push({ record, binding, root, matchType: 'exact' });
        } else if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
            matches.push({ record, binding, root, matchType: 'descendant' });
        }
    }

    if (matches.length === 0) {
        return {
            matched: false,
            reason: 'no_registered_project_for_cwd',
            bindingHostMatched: true,
        };
    }

    const longestRoot = Math.max(...matches.map((item) => item.root.length));
    const finalists = matches.filter((item) => item.root.length === longestRoot);
    if (finalists.length !== 1) {
        return {
            matched: false,
            reason: 'ambiguous_project_for_cwd',
            bindingHostMatched: true,
            candidates: finalists.map(({ record }) => record),
        };
    }

    const { record, binding, matchType } = finalists[0];
    const inspected = await inspectBinding(record, binding);
    return {
        matched: true,
        record,
        binding,
        bindingStatus: inspected.status,
        matchType,
    };
}

/**
 * 依据宿主当前目录识别已登记项目。输入路径只用于本次匹配，不写入登记表，
 * 响应也不返回 cwd 或 workspaceRoot。
 */
export async function identifyProjectSource(
    client: SiYuanClient,
    input: IdentifyProjectInput,
    options: ProjectSourceRuntimeOptions = {},
) {
    const match = await matchProjectSourceByCwd(client, input, options);
    if (match.matched === false) {
        return {
            matched: false,
            reason: match.reason,
            bindingHostMatched: match.bindingHostMatched,
            ...(match.candidates ? {
                candidates: match.candidates
                    .map((record) => ({ projectId: record.projectId, hubBlockId: record.hubBlockId, sourceKind: record.sourceKind }))
                    .sort((left, right) => left.projectId.localeCompare(right.projectId)),
            } : {}),
            localPathsIncluded: false,
        };
    }
    return {
        matched: true,
        projectId: match.record.projectId,
        hubBlockId: match.record.hubBlockId,
        sourceKind: match.record.sourceKind,
        bindingStatus: match.bindingStatus,
        matchType: match.matchType,
        localPathsIncluded: false,
    };
}

// 项目迁移仅需中枢登记表，不检查本机工程目录或读取源码清单。
export async function readProjectHubIds(client: SiYuanClient) {
    const registry = await readRegistry(client);
    return new Map(registry.projects.map(record => [record.projectId, record.hubBlockId]));
}

export async function readProjectSourceState(
    client: SiYuanClient,
    projectIdValue: string,
    options: ProjectSourceRuntimeOptions = {},
) {
    const projectId = normalizeProjectId(projectIdValue);
    const hostId = resolveProjectSourceHostId(options.hostId);
    const registry = await readRegistry(client);
    const record = registry.projects.find((item) => item.projectId === projectId);
    const binding = record?.bindings[hostId];
    const inspected = record ? await inspectBinding(record, binding) : { status: 'missing' as const, revisionVerified: false };
    return {
        projectId,
        exists: Boolean(record),
        bindingStatus: inspected.status,
        stateHash: hashWriteState(record ?? { projectId, missing: true }),
        record,
    };
}
