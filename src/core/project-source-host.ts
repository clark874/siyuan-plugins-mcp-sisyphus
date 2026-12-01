import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function validateHostId(value: string): string {
    if (!/^[a-z0-9][a-z0-9._:-]{2,127}$/i.test(value)) throw new Error('项目源宿主编号格式无效。');
    return value;
}

function hasCode(error: unknown, code: string): boolean {
    return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

export function resolveProjectSourceHostId(override?: string): string {
    const explicit = override?.trim() || process.env.SIYUAN_MCP_HOST_ID?.trim();
    if (explicit) return validateHostId(explicit);

    const home = os.homedir();
    const directory = path.join(home, '.siyuan-sisyphus');
    const filename = path.join(directory, 'project-source-host-id');
    const read = () => validateHostId(fs.readFileSync(filename, 'utf8').trim());
    try {
        return read();
    } catch (error) {
        if (!hasCode(error, 'ENOENT')) throw error;
    }

    // 首次采用现行旧编号，以复用已登记绑定。此后宿主名称变化不影响编号。
    const fingerprint = [os.hostname(), os.platform(), os.arch(), home].join('\n');
    const id = `host-${createHash('sha256').update(fingerprint).digest('hex').slice(0, 24)}`;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(directory, `.project-source-host-${randomUUID()}`);
    fs.writeFileSync(temporary, id + '\n', { flag: 'wx', mode: 0o600 });
    try {
        // 多个 MCP 进程同时首次读取时，只发布一个已经完整写好的文件。
        fs.linkSync(temporary, filename);
        return id;
    } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
        return read();
    } finally {
        fs.unlinkSync(temporary);
    }
}
