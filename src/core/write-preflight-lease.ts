import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolCategory } from './config';
import { canonicalizeWriteState, hashWriteState, writeHashDigest } from './write-safety-hash';

const TTL_MS = 10 * 60 * 1000;
export const SIGNED_LEASE = /^lease:v1:([0-9]{13}):([a-f0-9]{64}):([a-f0-9]{64}):([a-f0-9]{64})$/u;
const OLD_CREDENTIAL = /^(?:sha256:v1:)?[a-fA-F0-9]{4,64}$/u;

export interface WritePreflightLeaseScope {
    tool: ToolCategory;
    action: string;
    argsHash: string;
    targetIds: string[];
    requestId: string;
    kernelUrl: string;
}

/** 密钥仅保存在宿主本机，不进入思源同步目录或插件安装包。 */
function loadKey(): Buffer {
    const directory = path.join(os.homedir(), '.siyuan-sisyphus');
    const filename = path.join(directory, 'write-preflight-key');
    const read = () => {
        const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
            const state = fs.fstatSync(fd);
            if (!state.isFile() || state.size !== 32
                || (process.platform !== 'win32' && ((state.mode & 0o077) !== 0 || state.uid !== process.getuid?.()))) {
                throw new Error('预检签名密钥的文件权限或长度无效。');
            }
            return fs.readFileSync(fd);
        } finally {
            fs.closeSync(fd);
        }
    };
    try {
        return read();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = filename + '.' + randomBytes(16).toString('hex');
    fs.writeFileSync(temporary, randomBytes(32), { flag: 'wx', mode: 0o600 });
    try {
        fs.linkSync(temporary, filename);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
        fs.unlinkSync(temporary);
    }
    return read();
}

export class WritePreflightSigner {
    private key?: Buffer;

    constructor(private readonly readKey = loadKey, private readonly audience = 'local-coordinator') {}

    static forGateway(audience: string) {
        return new WritePreflightSigner(loadKey, audience);
    }

    private signature(payload: string, scope: WritePreflightLeaseScope): Buffer {
        return createHmac('sha256', this.key ??= this.readKey())
            .update(canonicalizeWriteState([payload, scope.tool, scope.action, scope.argsHash,
                scope.requestId, scope.kernelUrl, this.audience]))
            .digest();
    }

    issue(scope: WritePreflightLeaseScope, fullHash: string, now = Date.now()) {
        const leaseExpiresAt = now + TTL_MS;
        const targets = writeHashDigest(hashWriteState([...scope.targetIds].sort()));
        const payload = `lease:v1:${leaseExpiresAt}:${writeHashDigest(fullHash)}:${targets}`;
        return { credential: `${payload}:${this.signature(payload, scope).toString('hex')}`, leaseExpiresAt };
    }

    resolve(scope: WritePreflightLeaseScope, credential: string, now = Date.now()) {
        const match = SIGNED_LEASE.exec(credential);
        if (!match) return { reason: OLD_CREDENTIAL.test(credential) ? 'server_restarted' : 'invalid_format' } as const;
        const [, expires, digest, targets, mac] = match;
        const payload = credential.slice(0, -(mac.length + 1));
        if (!timingSafeEqual(this.signature(payload, scope), Buffer.from(mac, 'hex'))) return { reason: 'scope_or_signature_mismatch' } as const;
        if (Number(expires) <= now) return { reason: 'expired' } as const;
        if (targets !== writeHashDigest(hashWriteState([...scope.targetIds].sort()))) return { reason: 'target_modified' } as const;
        return { fullHash: `sha256:v1:${digest}` };
    }
}
