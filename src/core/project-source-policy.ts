type ProjectSourcePolicyStorage = {
    fs: typeof import('node:fs');
    path: typeof import('node:path');
    home: string;
    uniqueSuffix: () => string;
};

export function getProjectSourcePolicyStorage(): ProjectSourcePolicyStorage | undefined {
    const nodeRequire = typeof require === 'function' ? require
        : (globalThis as { require?: NodeRequire }).require;
    if (!nodeRequire) return;
    try {
        return {
            fs: nodeRequire('node:fs'),
            path: nodeRequire('node:path'),
            home: nodeRequire('node:os').homedir(),
            uniqueSuffix: nodeRequire('node:crypto').randomUUID,
        };
    } catch {
        return undefined;
    }
}

function policyPath({ home, path }: ProjectSourcePolicyStorage): string {
    return path.join(home, '.siyuan-sisyphus', 'project-source-roots.json');
}

export function readAllowedWorkspaceRoots(storage = getProjectSourcePolicyStorage()): string[] {
    if (!storage) return [];
    try {
        const { fs, path } = storage;
        const roots: unknown = JSON.parse(fs.readFileSync(policyPath(storage), 'utf8'));
        if (!Array.isArray(roots) || roots.length > 64 || !roots.every(root =>
            typeof root === 'string' && path.isAbsolute(root) && path.normalize(root) === root && root !== path.parse(root).root)) {
            throw new Error('本机项目根目录白名单格式无效。');
        }
        return [...new Set(roots as string[])].sort();
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
        throw error;
    }
}

export function saveAllowedWorkspaceRoots(input: string[], storage = getProjectSourcePolicyStorage()): string[] {
    if (!storage) throw new Error('当前环境没有可用的本机设置通道。');
    const { fs, path } = storage;
    if (input.length > 64) throw new Error('最多可登记 64 个项目根目录。');
    const roots = [...new Set(input.map(value => {
        if (!path.isAbsolute(value) || value.split(/[\\/]/u).includes('..')) {
            throw new Error('请填写没有上级跳转的绝对目录。');
        }
        const root = fs.realpathSync(value);
        if (root === path.parse(root).root || !fs.statSync(root).isDirectory()) {
            throw new Error('请选择实际项目目录。');
        }
        return root;
    }))].sort();
    const file = policyPath(storage);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${storage.uniqueSuffix()}.tmp`;
    try {
        fs.writeFileSync(temp, `${JSON.stringify(roots)}\n`, { flag: 'wx', mode: 0o600 });
        fs.renameSync(temp, file);
    } finally {
        fs.rmSync(temp, { force: true });
    }
    return roots;
}
