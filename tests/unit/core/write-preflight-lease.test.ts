import { describe, expect, it } from 'vitest';
import { WritePreflightSigner, type WritePreflightLeaseScope } from '@/core/write-preflight-lease';
import { hashWriteState } from '@/core/write-safety-hash';

describe('签名预检凭据', () => {
    const scope: WritePreflightLeaseScope = {
        tool: 'block', action: 'update', argsHash: hashWriteState({ data: '新内容' }),
        targetIds: ['one', 'two'], kernelUrl: 'http://127.0.0.1:6806',
        requestId: '019c1234-5678-7abc-8def-0123456789ab',
    };
    const now = 1796350000000;
    const fullHash = hashWriteState('原文');

    it('可由重建的签名器读取，且限于签发的请求和有效期', () => {
        const key = Buffer.alloc(32, 37);
        const { credential, leaseExpiresAt } = new WritePreflightSigner(() => key).issue(scope, fullHash, now);
        const restarted = new WritePreflightSigner(() => Buffer.from(key));
        expect(restarted.resolve({ ...scope, targetIds: ['two', 'one'] }, credential, now + 100)).toEqual({ fullHash });
        expect(restarted.resolve(scope, credential, leaseExpiresAt)).toEqual({ reason: 'expired' });
        expect(restarted.resolve({ ...scope, requestId: 'another' }, credential, now))
            .toEqual({ reason: 'scope_or_signature_mismatch' });
        expect(restarted.resolve(scope, 'sha256:v1:1234', now)).toEqual({ reason: 'server_restarted' });
    });
});
