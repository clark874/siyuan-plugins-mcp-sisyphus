import { createServer } from 'node:net';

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
    try {
        return await work();
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
}
