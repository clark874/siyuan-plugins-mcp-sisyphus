import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer } from 'node:net';

// 仅允许同一次持锁任务复用账本。解锁时让仍持有异步上下文的回调同步失效。
const locks = new AsyncLocalStorage<{ active: boolean; ledger?: object }>();

export function currentGatewayLock() {
    const lock = locks.getStore();
    return lock?.active ? lock : undefined;
}

// 同机网关共享一把内核级互斥锁。仅绑定回环地址，不收发数据，进程退出自动释放。
// 锁覆盖检查、执行、回读和持久化。禁止在锁超时后降级为无锁写入。
export async function withGatewayLock<T>(work: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + 30_000;
    let server: ReturnType<typeof createServer>;
    for (;;) {
        server = createServer(socket => socket.destroy());
        try {
            await new Promise<void>((resolve, reject) => {
                server.once('error', reject);
                server.listen({ host: '127.0.0.1', port: 36807, exclusive: true }, resolve);
            });
            break;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || Date.now() >= deadline) {
                throw new Error('本机严格写入锁不可用（127.0.0.1:36807），未执行写入。');
            }
            await new Promise(resolve => setTimeout(resolve, 80 + Math.random() * 120));
        }
    }
    const lock = { active: true, ledger: undefined };
    try {
        return await locks.run(lock, work);
    } finally {
        lock.active = false;
        lock.ledger = undefined;
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
}
