import { randomBytes } from 'node:crypto';

import type { SiYuanClient } from '../api/client';
import { currentGatewayLock } from './gateway-lock';
import { hashWriteState } from './write-safety-hash';
import type { ToolCategory } from './config';

export const WRITE_SAFETY_LEDGER_PATH = '/data/storage/sisyphus-runtime/writeSafetyLedger';
const LEGACY_LEDGER_PATH = '/data/storage/petal/siyuan-plugins-mcp-sisyphus/writeSafetyLedger';
export const WRITE_SAFETY_LEDGER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const WRITE_SAFETY_LEDGER_MAX_ENTRIES = 2048;

export type WriteLedgerState =
    | 'preparing'
    | 'executing'
    | 'committed'
    | 'unknown'
    | 'failed_before_execute';

export interface TimelineProgress {
    lastConfirmedStage: 'documents_checked' | 'snapshot_created' | 'tagging' | 'tags_written' | 'indices_written' | 'readback_partial' | 'readback';
    nonce: string;
    created: number;
    snapshotId?: string;
    taggedIds: string[];
    verifiedIds: string[];
}

export const TIMELINE_JOURNAL = Symbol('timeline-journal');
export interface TimelineJournal {
    resume?: TimelineProgress;
    save(progress: TimelineProgress): Promise<void>;
}

export function receiptQuery(requestId: string) {
    return { tool: 'system', action: 'get_write_receipt', requestId };
}

export interface WriteLedgerEntry {
    requestId: string;
    tool: ToolCategory;
    action: string;
    argsHash: string;
    targetIds: string[];
    state: WriteLedgerState;
    createdAt: number;
    updatedAt: number;
    progress?: TimelineProgress;
    result?: Record<string, unknown>;
}

interface LedgerFile {
    version: 1;
    entries: WriteLedgerEntry[];
}

export class WriteSafetyLedger {
    private readonly client: SiYuanClient;
    private entries = new Map<string, WriteLedgerEntry>();
    private serial: Promise<void> = Promise.resolve();

    constructor(client: SiYuanClient) {
        this.client = client;
    }

    // 查询从已持久化版本取数，不触发迁移，也不依赖当前进程的账本缓存。
    async lookup(requestId: string): Promise<WriteLedgerEntry | undefined> {
        assertFreshUuidV7(requestId);
        const ledger = await this.readLedger(WRITE_SAFETY_LEDGER_PATH) ?? await this.readLedger(LEGACY_LEDGER_PATH);
        return ledger?.entries.find(item => item.requestId === requestId && Date.now() - item.createdAt <= WRITE_SAFETY_LEDGER_TTL_MS);
    }

    async inspect(
        requestId: string,
        tool: ToolCategory,
        action: string,
        args: Record<string, unknown>,
    ): Promise<{ argsHash: string; entry?: WriteLedgerEntry }> {
        assertFreshUuidV7(requestId);
        // 同一工作区的其他网关可能已更新账本。每次获得互斥锁后首读必须取持久化版本。
        return this.exclusive(async () => {
            await this.load();
            const argsHash = hashWriteState(stripSafetyFields(args));
            const entry = this.entries.get(requestId);
            if (!entry) return { argsHash };
            if (entry.tool !== tool || entry.action !== action || entry.argsHash !== argsHash) {
                throw safetyError(
                    'idempotency_conflict',
                    `requestId ${requestId} 已用于其他操作，不能复用。先回读原目标；确认需要新操作后重新预检并使用新签发的 requestId。`,
                );
            }
            return { argsHash, entry: structuredClone(entry) };
        });
    }

    async record(
        entry: Omit<WriteLedgerEntry, 'createdAt' | 'updatedAt'> & Partial<Pick<WriteLedgerEntry, 'createdAt'>>,
    ): Promise<WriteLedgerEntry> {
        return this.exclusive(async () => {
            await this.load();
            const now = Date.now();
            const previous = this.entries.get(entry.requestId);
            if (!previous && this.entries.size >= WRITE_SAFETY_LEDGER_MAX_ENTRIES) {
                throw safetyError(
                    'write_ledger_capacity',
                    'The write-safety ledger is full and has no expired records. No write was attempted.',
                );
            }
            const next: WriteLedgerEntry = {
                ...entry,
                progress: entry.progress ?? previous?.progress,
                targetIds: [...entry.targetIds].sort(),
                createdAt: entry.createdAt ?? previous?.createdAt ?? now,
                updatedAt: now,
            };
            // 持锁期间复用的进度和回执不可被调用方通过嵌套引用改写。
            this.entries.set(next.requestId, structuredClone(next));
            try {
                await this.persist();
            } catch (error) {
                const lock = currentGatewayLock();
                if (lock) lock.ledger = undefined;
                if (previous) this.entries.set(previous.requestId, previous);
                else this.entries.delete(next.requestId);
                throw error;
            }
            return next;
        });
    }

    private async load(): Promise<void> {
        const lock = currentGatewayLock();
        if (lock?.ledger === this) {
            this.prune(Date.now());
            return;
        }
        if (lock) lock.ledger = undefined;
        try {
            const current = await this.readLedger(WRITE_SAFETY_LEDGER_PATH);
            const legacy = current === null ? await this.readLedger(LEGACY_LEDGER_PATH) : null;
            // 重新读取时保留本进程已确认、尚未过期的回执，避免暂时缺失导致重复执行。
            for (const entry of (current ?? legacy)?.entries ?? []) {
                const local = this.entries.get(entry.requestId);
                if (!local || entry.updatedAt >= local.updatedAt) this.entries.set(entry.requestId, entry);
            }
            this.prune(Date.now());
            // 旧文件保留用于恢复；迁移落盘成功之前，禁止执行依赖账本的写操作。
            if (legacy !== null) {
                await this.persist();
            }
            if (lock?.active) lock.ledger = this;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw safetyError('write_ledger_unavailable', `Cannot load the write-safety ledger: ${message}`);
        }
    }

    private async readLedger(path: string): Promise<LedgerFile | null> {
        let raw: string;
        try {
            raw = await this.client.readFile(path);
        } catch (error) {
            if (/HTTP error: 404\b/i.test(error instanceof Error ? error.message : String(error))) return null;
            throw error;
        }
        const parsed = JSON.parse(raw) as Partial<LedgerFile> | FileApiErrorEnvelope;
        // 思源 getFile 可通过 HTTP 202 返回缺失文件的 JSON 错误信封。
        if (isMissingFileEnvelope(parsed)) return null;
        if (isFileApiErrorEnvelope(parsed)) {
            throw new Error(`SiYuan file API error: ${parsed.code} - ${parsed.msg}`);
        }
        if (parsed.version !== 1 || !Array.isArray(parsed.entries) || !parsed.entries.every(isLedgerEntry)) {
            throw new Error('Unsupported or malformed write-safety ledger.');
        }
        return parsed as LedgerFile;
    }

    private prune(now: number): void {
        for (const [requestId, entry] of this.entries) {
            if (now - entry.createdAt > WRITE_SAFETY_LEDGER_TTL_MS) this.entries.delete(requestId);
        }
    }

    private async persist(): Promise<void> {
        const payload: LedgerFile = {
            version: 1,
            entries: [...this.entries.values()].sort((a, b) => a.createdAt - b.createdAt),
        };
        await this.client.writeFile(WRITE_SAFETY_LEDGER_PATH, JSON.stringify(payload));
    }

    private async exclusive<T>(work: () => Promise<T>): Promise<T> {
        const previous = this.serial;
        let release!: () => void;
        this.serial = new Promise<void>((resolve) => { release = resolve; });
        await previous;
        try {
            return await work();
        } finally {
            release();
        }
    }
}

interface FileApiErrorEnvelope {
    code: number;
    msg: string;
    data?: unknown;
}

function isFileApiErrorEnvelope(value: unknown): value is FileApiErrorEnvelope {
    if (!value || typeof value !== 'object') return false;
    const envelope = value as Partial<FileApiErrorEnvelope>;
    return typeof envelope.code === 'number' && typeof envelope.msg === 'string';
}

function isMissingFileEnvelope(value: unknown): value is FileApiErrorEnvelope {
    return isFileApiErrorEnvelope(value) && value.code === 404;
}

export function stripSafetyFields(args: Record<string, unknown>): Record<string, unknown> {
    const out = { ...args };
    delete out.requestId;
    delete out.validateOnly;
    delete out.expectedHash;
    delete out.expectedStateHash;
    delete out.expectedStructureHash;
    delete out.expectedValueHash;
    delete out.expectedManifestHash;
    delete out.expectedSourceHash;
    return out;
}

export function safetyError(code: string, message: string): Error & { code: string } {
    return Object.assign(new Error(message), { name: 'WriteSafetyError', code });
}

function assertFreshUuidV7(requestId: string): void {
    const match = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.exec(requestId);
    if (!match) {
        throw safetyError('invalid_request_id', 'requestId 须为完整 UUIDv7（8-4-4-4-12）。请使用标准 UUIDv7 生成器，或从预检原样回传 issuedRequestId，包括所有前导零。本次未执行写入。');
    }
    const timestamp = Number.parseInt(`${match[1]}${match[2]}`, 16);
    const age = Date.now() - timestamp;
    if (!Number.isFinite(timestamp) || age > WRITE_SAFETY_LEDGER_TTL_MS || age < -5 * 60 * 1000) {
        throw safetyError('request_id_expired', 'requestId timestamp is expired or unreasonably far in the future.');
    }
}

/**
 * 由服务端签发严格写入使用的新鲜 UUIDv7。
 * 宿主可使用标准 UUIDv7 生成器；没有对应能力时可回传本函数签发的编号。
 */
export function createFreshUuidV7(now = Date.now()): string {
    const bytes = randomBytes(16);
    let timestamp = BigInt(Math.trunc(now));
    for (let index = 5; index >= 0; index -= 1) {
        bytes[index] = Number(timestamp & 0xffn);
        timestamp >>= 8n;
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isLedgerEntry(value: unknown): value is WriteLedgerEntry {
    if (!value || typeof value !== 'object') return false;
    const entry = value as Partial<WriteLedgerEntry>;
    return typeof entry.requestId === 'string'
        && typeof entry.tool === 'string'
        && typeof entry.action === 'string'
        && typeof entry.argsHash === 'string'
        && Array.isArray(entry.targetIds)
        && typeof entry.state === 'string'
        && typeof entry.createdAt === 'number'
        && typeof entry.updatedAt === 'number';
}
