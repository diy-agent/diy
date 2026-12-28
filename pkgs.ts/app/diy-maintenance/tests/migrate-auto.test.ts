// migrate-auto.test.ts —— DB 迁移自动开始 / 重试 / 幂等 / 事件补发（u58）。
//
// 判据：启动后有 pending 就自动起迁移子进程（不点按钮）；失败自动重试有限次；
// POST /api/migrate/start 幂等；SSE 后连的客户端能补到已发生的事件。

import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

import type { DiyConfig } from '@diy-agent/diy-runtime';
import { createMigrateModeApp, type MigrationProbe } from '../src/migrate-mode';

const dirs: string[] = [];
function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'diy-migrate-auto-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

interface FakeChild {
    child: ChildProcess;
    stdout: PassThrough;
    stderr: PassThrough;
    exit(code: number | null): void;
    emitStdout(text: string): void;
}

function fakeChild(): FakeChild {
    const emitter = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(emitter, {
        stdout,
        stderr,
        kill: () => true,
    });
    return {
        child: emitter as unknown as ChildProcess,
        stdout,
        stderr,
        exit: (code) => {
            emitter.emit('close', code);
        },
        emitStdout: (text) => {
            stdout.write(text);
        },
    };
}

const pendingProbe: MigrationProbe = {
    applied: 5,
    total: 7,
    pending: true,
    missing: ['step-a', 'step-b'],
    unknown: [],
    drift: [],
};

function configOf(dbPath: string): DiyConfig {
    return { dbPath, home: join(dbPath, '..'), tools: 'files', webDir: undefined } as unknown as DiyConfig;
}

async function listen(app: { handle: (req: never, res: never) => Promise<void> }): Promise<{
    base: string;
    close: () => Promise<void>;
}> {
    const server = createServer((req, res) => {
        void app.handle(req as never, res as never);
    });
    await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            resolve();
        });
    });
    const port = (server.address() as { port: number }).port;
    return {
        base: `http://127.0.0.1:${String(port)}`,
        close: async () => {
            await new Promise<void>((resolve) => {
                server.close(() => {
                    resolve();
                });
            });
        },
    };
}

describe('createMigrateModeApp 自动迁移（u58）', () => {
    it('pending → 构建即自动开始（不需 POST start）；POST start 幂等（不报错）', async () => {
        const dir = tempDir();
        const children: FakeChild[] = [];
        const app = await createMigrateModeApp({
            config: configOf(join(dir, 'diy.db')),
            port: () => null,
            info: () => ({ app: 'diy' }),
            probe: pendingProbe,
            onDone: async () => {},
            retryDelayMs: 1,
            spawn: () => {
                const fake = fakeChild();
                children.push(fake);
                return fake.child;
            },
        });
        const srv = await listen(app as never);
        try {
            expect(children).toHaveLength(1);
            const state = (await (await fetch(`${srv.base}/api/migrate/state`)).json()) as Record<string, unknown>;
            expect(state['mode']).toBe('migrate');
            expect(state['running']).toBe(true);
            expect(state['autoStart']).toBe(true);
            expect(state['attempt']).toBe(1);
            expect(state['maxAttempts']).toBe(3);

            const started = await fetch(`${srv.base}/api/migrate/start`, { method: 'POST' });
            expect(started.status).toBe(202);
            const body = (await started.json()) as { ok: boolean; started: boolean; running: boolean };
            expect(body).toEqual({ ok: true, started: false, running: true });
            expect(children).toHaveLength(1); // 没有起第二个子进程
        } finally {
            await srv.close();
            app.close();
        }
    });

    it('失败自动重试（最多 2 次）；重试用尽停在 failed 状态（attempt=maxAttempts）', async () => {
        const dir = tempDir();
        const children: FakeChild[] = [];
        let done = 0;
        const app = await createMigrateModeApp({
            config: configOf(join(dir, 'diy.db')),
            port: () => null,
            info: () => ({ app: 'diy' }),
            probe: pendingProbe,
            onDone: async () => {
                done += 1;
            },
            autoRetries: 1,
            retryDelayMs: 5,
            spawn: () => {
                const fake = fakeChild();
                children.push(fake);
                return fake.child;
            },
        });
        const srv = await listen(app as never);
        try {
            expect(children).toHaveLength(1);
            children[0]!.exit(1);
            await sleep(30);
            expect(children).toHaveLength(2);
            children[1]!.exit(1);
            await sleep(30);
            expect(children).toHaveLength(2); // 用尽重试：不再起第三个
            const state = (await (await fetch(`${srv.base}/api/migrate/state`)).json()) as Record<string, unknown>;
            expect(state['running'] !== true).toBe(true);
            expect(state['attempt']).toBe(2);
            expect(state['maxAttempts']).toBe(2);
            expect(state['switching']).toBe(false);
            expect(done).toBe(0);
        } finally {
            await srv.close();
            app.close();
        }
    });

    it('重试成功 → 走 onDone 并报 switching；SSE 后连上能补发本次事件', async () => {
        const dir = tempDir();
        const children: FakeChild[] = [];
        let done = 0;
        const app = await createMigrateModeApp({
            config: configOf(join(dir, 'diy.db')),
            port: () => null,
            info: () => ({ app: 'diy' }),
            probe: pendingProbe,
            onDone: async () => {
                done += 1;
            },
            autoRetries: 1,
            retryDelayMs: 5,
            spawn: () => {
                const fake = fakeChild();
                children.push(fake);
                return fake.child;
            },
        });
        const srv = await listen(app as never);
        try {
            children[0]!.exit(1);
            await sleep(30);
            expect(children).toHaveLength(2);
            children[1]!.emitStdout(`${'@@'}{"kind":"step","event":{"id":"step-a","title":"A","state":"running"}}\n`);
            await sleep(10);

            // SSE 后连：应补发本次尝试的事件（started / step）
            const controller = new AbortController();
            const response = await fetch(`${srv.base}/api/migrate/events`, { signal: controller.signal });
            const reader = response.body!.getReader();
            let text = '';
            for (let i = 0; i < 8 && !text.includes('"kind":"step"'); i += 1) {
                const chunk = await reader.read();
                if (chunk.done) break;
                text += new TextDecoder().decode(chunk.value);
            }
            controller.abort();
            expect(text).toContain('"kind":"started"');
            expect(text).toContain('"kind":"step"');
            expect(text).toContain('step-a');

            children[1]!.exit(0);
            await sleep(20);
            expect(done).toBe(1);
            const state = (await (await fetch(`${srv.base}/api/migrate/state`)).json()) as Record<string, unknown>;
            expect(state['switching']).toBe(true);
        } finally {
            await srv.close();
            app.close();
        }
    });

    it('迁移成功到真 app 装配完成前报 switching（空窗不返回开始前快照）', async () => {
        const dir = tempDir();
        const children: FakeChild[] = [];
        let finishDone: (() => void) | undefined;
        const app = await createMigrateModeApp({
            config: configOf(join(dir, 'diy.db')),
            port: () => null,
            info: () => ({ app: 'diy' }),
            probe: pendingProbe,
            onDone: () =>
                new Promise<void>((resolve) => {
                    finishDone = resolve;
                }),
            spawn: () => {
                const fake = fakeChild();
                children.push(fake);
                return fake.child;
            },
        });
        const srv = await listen(app as never);
        try {
            children[0]!.exit(0);
            await sleep(20);
            const state = (await (await fetch(`${srv.base}/api/migrate/state`)).json()) as Record<string, unknown>;
            expect(state['mode']).toBe('migrate');
            expect(state['switching']).toBe(true);
            finishDone?.();
            await sleep(20);
        } finally {
            await srv.close();
            app.close();
        }
    });

    it('autoStart:false 时保持空闲（旧单测口径 / 兼容）', async () => {
        const dir = tempDir();
        let spawned = 0;
        const app = await createMigrateModeApp({
            config: configOf(join(dir, 'diy.db')),
            port: () => null,
            info: () => ({ app: 'diy' }),
            probe: pendingProbe,
            onDone: async () => {},
            autoStart: false,
            spawn: () => {
                spawned += 1;
                return fakeChild().child;
            },
        });
        const srv = await listen(app as never);
        try {
            expect(spawned).toBe(0);
            const state = (await (await fetch(`${srv.base}/api/migrate/state`)).json()) as Record<string, unknown>;
            expect(state['running']).toBeUndefined();
            expect(state['autoStart']).toBe(false);
        } finally {
            await srv.close();
            app.close();
        }
    });
});
