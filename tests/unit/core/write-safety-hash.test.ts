import { describe, expect, it } from 'vitest';

import {
    canonicalizeWriteState,
    hashWriteState,
    isVersionedWriteHash,
} from '@/core/write-safety-hash';

describe('write state hashing', () => {
    it('is stable across object key order and Unicode input', () => {
        const left = hashWriteState({ 文档: '你好', b: 2, a: { y: true, x: null } });
        const right = hashWriteState({ a: { x: null, y: true }, b: 2, 文档: '你好' });
        expect(left).toBe(right);
        expect(isVersionedWriteHash(left)).toBe(true);
    });

    it('preserves array order and distinguishes undefined from null', () => {
        expect(hashWriteState([1, 2])).not.toBe(hashWriteState([2, 1]));
        expect(hashWriteState({ value: undefined })).not.toBe(hashWriteState({ value: null }));
        expect(canonicalizeWriteState({ value: undefined })).toContain('undefined');
    });


});
