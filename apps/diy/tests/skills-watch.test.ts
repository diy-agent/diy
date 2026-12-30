// tests/skills-watch.test.ts —— 技能目录变化 → 广播 `skills.changed`（Work #280 共享 watch 注册表）。
//
// 钉：宿主 `watchSkillsForChat` 改走 entity-runtime 的共享 watch 注册表（`watchPaths`）之后，
// 技能目录里新建一个技能仍会：
//   · 广播房间事件 `skills.changed`（UI 收到重拉 skills.list）；
//   · 失效共享 catalog —— 再调 `skills.list` 能看到新技能。
// 不再自己建第二套 fs.watch（共享去重在 watch-cache.test.ts 里钉）。

import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';
import { resolveConfig } from '@diy-agent/diy-runtime';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDiyApp, type DiyApp } from '../server/app';

const moduleDir = join(import.meta.dirname, '..');
let home = '';
let projectRoot = '';
let app: DiyApp;
let server: Server;
let transport: WsTransport;
let binding: ChannelClientBinding;

interface WatchResult {
    cursor: number;
    cursorExpired: boolean;
    timedOut: boolean;
    events: Array<{ cursor: number; scope: string; kind: string; at: number }>;
}

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy-skills-watch-'));
    projectRoot = mkdtempSync(join(tmpdir(), 'diy-skills-watch-proj-'));
    app = await createDiyApp({
        config: await resolveConfig({ moduleDir, mode: 'development', overrides: { home } }),
        webDir: null,
    });
    server = createServer(app.handle);
    server.on('upgrade', (req, socket, head) => {
        app.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('没有端口');
    transport = new WsTransport(await connectWs(`ws://127.0.0.1:${address.port}/rpc`, { timeoutMs: 2_000 }));
    binding = new ChannelClientBinding(transport);
});

afterEach(async () => {
    transport.close();
    app.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
});

function call<T>(method: string, input: unknown = {}): Promise<T> {
    return binding.invoke<unknown, T>(`diy.${method}`, { input });
}

describe('技能目录 watch（共享注册表）', () => {
    it('skills.list 之后新建技能 → 广播 skills.changed，且 skills.list 立刻看到新技能', async () => {
        const project = await call<{ id: string }>('projects.create', { name: 'watch项目', dir: projectRoot });
        // 项目层技能目录要先存在（目录不存在时 watch 安全退化，靠 catalog 30s 兜底 —— 现行为）
        mkdirSync(join(projectRoot, '.agents', 'skills'), { recursive: true });

        const before = await call<{ rows: Array<{ name: string }> }>('skills.list', { chatId: project.id });
        expect(before.rows.map((row) => row.name)).not.toContain('watched-demo');
        // 订阅必须在变化之前拿到 cursor（读-等之间不丢事件）
        const { cursor } = await call<WatchResult>('wait.watch', {});

        const pending = call<WatchResult>('wait.watch', {
            scopes: [`chat:${project.id}`],
            sinceCursor: cursor,
            timeoutMs: 3_000,
        });

        const dir = join(projectRoot, '.agents', 'skills', 'watched-demo');
        mkdirSync(dir, { recursive: true });
        writeFileSync(
            join(dir, 'SKILL.md'),
            '---\nname: watched-demo\ndescription: 新建技能触发广播\n---\n\n正文\n',
            'utf-8',
        );

        const woke = await pending;
        expect(woke.timedOut).toBe(false);
        expect(
            woke.events.some((event) => event.scope === `chat:${project.id}` && event.kind === 'skills.changed'),
        ).toBe(true);

        const after = await call<{ rows: Array<{ name: string; desc: string }> }>('skills.list', {
            chatId: project.id,
        });
        expect(after.rows.find((row) => row.name === 'watched-demo')?.desc).toBe('新建技能触发广播');
    });

    it('diy.yaml 的 skills.customDirs（相对项目目录）里的技能出现在 skills.list，source = custom；内置 diy-agent-a2ui 也在', async () => {
        const project = await call<{ id: string }>('projects.create', { name: 'custom项目', dir: projectRoot });
        mkdirSync(join(projectRoot, '.agents', 'skills'), { recursive: true });
        const customDir = join(projectRoot, 'my-skills', 'nested', 'demo-custom');
        mkdirSync(customDir, { recursive: true });
        writeFileSync(
            join(customDir, 'SKILL.md'),
            '---\nname: demo-custom\ndescription: 来自 diy.yaml customDirs\n---\n\n正文\n',
            'utf-8',
        );
        writeFileSync(
            join(projectRoot, 'diy.yaml'),
            'project:\n  name: demo\nskills:\n  customDirs:\n    - ./my-skills\n',
            'utf-8',
        );

        const res = await call<{ rows: Array<{ name: string; source: string; path: string }> }>('skills.list', {
            chatId: project.id,
        });
        const custom = res.rows.find((row) => row.name === 'demo-custom');
        expect(custom?.source).toBe('custom');
        expect(custom?.path).toBe(join(customDir, 'SKILL.md'));
        // 随包发布的内置技能（bundled，rank 400）
        const bundled = res.rows.find((row) => row.name === 'diy-agent-a2ui');
        expect(bundled?.source).toBe('bundled');
    });
});
