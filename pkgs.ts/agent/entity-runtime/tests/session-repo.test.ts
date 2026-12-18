// session-repo.test.ts —— 会话自己的 git 仓（#134 实验）。
//
// 判据：
//   R1 仓里的目录树按 git 口径：跟踪 + 未跟踪未忽略都在；.gitignore 忽略的不在；`.gitignore` 正文随值给出
//   R2 建仓幂等 + 轮边界自动存档（`--no-gpg-sign` 能压过仓内的 commit.gpgsign=true）
//   R3 挂载：`repo:main` 是上下文动态单元（`vars.mounts['repo:main']`，只列文件名不列正文）
//   R4 BotRuntime：有 taskDir 就有主仓；active 批 → 批仓跟着挂上、turn 边界自动 commit
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createMountLayer } from '@diy-agent/context';

import { clearWatchCache } from '../src/watch-cache';
import {
    commitSessionRepo,
    ensureSessionRepo,
    registerRepoNamespace,
    sessionRepoValueOf,
} from '../src/session-repo';
import { createChatContext } from '../src/system-context';
import { makeChat, waitFor, BOT_A, HUMAN } from './support/harness';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'session-repo-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    clearWatchCache();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('R1 目录树按 git 口径过滤', () => {
    it('跟踪 + 未跟踪未忽略都在；忽略项不在；.gitignore 正文给出', () => {
        const dir = join(tmp(), 'main');
        expect(ensureSessionRepo(dir)).toBe(true);
        writeFileSync(join(dir, 'plan.md'), '# 计划\n');
        writeFileSync(join(dir, 'debug.log'), 'noise');
        writeFileSync(join(dir, '.gitignore'), ['*.log', 'draft/', ''].join('\n'));
        writeFileSync(join(dir, 'draft.md'), 'x');

        const value = sessionRepoValueOf(dir);
        expect(value).toBeDefined();
        expect(value!.files).toContain('plan.md');
        // 被忽略的不在
        expect(value!.files).not.toContain('debug.log');
        // `.gitignore` 自身是跟踪对象（也列出来），正文随值给
        expect(value!.files).toContain('.gitignore');
        expect(value!.ignore).toContain('*.log');
    });

    it('已删但未提交的文件不进列表', () => {
        const dir = join(tmp(), 'main');
        ensureSessionRepo(dir);
        writeFileSync(join(dir, 'temp.md'), 'x');
        commitSessionRepo(dir, 'first');
        rmSync(join(dir, 'temp.md'));
        expect(sessionRepoValueOf(dir)!.files).not.toContain('temp.md');
    });
});

describe('R2 建仓幂等 + 自动存档', () => {
    it('commit 成功；没改动时 committed:false；--no-gpg-sign 压过仓内 commit.gpgsign', () => {
        const dir = join(tmp(), 'main');
        expect(ensureSessionRepo(dir)).toBe(true);
        expect(ensureSessionRepo(dir)).toBe(true); // 幂等

        // 故意把仓配置成「要 GPG 签名」且 gpg 不可用：自动存档必须照样成功
        execFileSync('git', ['-C', dir, 'config', 'commit.gpgsign', 'true']);
        execFileSync('git', ['-C', dir, 'config', 'gpg.program', '/nonexistent-gpg']);

        writeFileSync(join(dir, 'a.md'), 'hello');
        const first = commitSessionRepo(dir, 'auto 1');
        expect(first.ok).toBe(true);
        expect(first.committed).toBe(true);

        const second = commitSessionRepo(dir, 'auto 2');
        expect(second.ok).toBe(true);
        expect(second.committed).toBe(false);

        const log = execFileSync('git', ['-C', dir, 'log', '--oneline'], { encoding: 'utf8' }).trim().split('\n');
        expect(log).toHaveLength(1);
        expect(log[0]).toContain('auto 1');
    });
});

describe('R3 挂载：目录树是上下文动态单元（vars.mounts，只列文件名）', () => {
    it('挂 repo:main → 增量落 `mounts[repo:main]`，值含文件名、不含正文', () => {
        const base = tmp();
        const dir = join(base, 'main');
        ensureSessionRepo(dir);
        writeFileSync(join(dir, 'PLAN.md'), 'SECRET_BODY_SHOULD_NOT_IN_CONTEXT');
        const layer = createMountLayer();
        registerRepoNamespace(layer, { base, keys: () => ['main'] });

        const ctx = createChatContext({
            spec: { id: 'chat:r3', type: 'project', data: { name: '会话仓测试' } },
            cwd: tmp(),
            skillsRoot: join(tmp(), 'agents'),
            mounts: layer,
        });
        ctx.open();
        ctx.commit();

        expect(layer.mount('repo:main').ok).toBe(true);
        const step = ctx.step();
        expect(step.delta?.paths).toEqual(["mounts['repo:main']"]);
        expect(step.user).toContain('PLAN.md');
        expect(step.user).not.toContain('SECRET_BODY_SHOULD_NOT_IN_CONTEXT');

        // 压缩 / 重启后新建上下文段：system 全量里仍有这棵树（挂载集持久，值每次现算）
        const rebuilt = createChatContext({
            spec: { id: 'chat:r3', type: 'project', data: { name: '会话仓测试' } },
            cwd: tmp(),
            skillsRoot: join(tmp(), 'agents'),
            mounts: layer,
        }).open().system;
        expect(rebuilt).toContain('PLAN.md');
        expect(rebuilt).not.toContain('SECRET_BODY_SHOULD_NOT_IN_CONTEXT');
    });
});

describe('R4 BotRuntime：主仓 + 批仓跟着 active 批挂上，轮边界自动 commit', () => {
    it('构造即有主仓；active 批 → 批仓挂上；写文件后 turn.end 自动存档', async () => {
        const taskDir = tmp();
        const spec = {
            id: 'chat:repo',
            type: 'task' as const,
            data: { title: '会话仓测试', taskDir },
            botId: BOT_A.id,
        };
        const harness = makeChat({ spec, cwd: taskDir, reply: () => 'ok' });
        const mainDir = join(taskDir, 'repo', 'main');

        expect(existsSync(join(mainDir, '.git'))).toBe(true);
        expect(harness.chat.mounts.isMounted('repo:main')).toBe(true);

        // 开一个 active 批：下一轮 turn.start 时批仓该出现
        harness.store.saveBatch({ taskId: spec.id, title: '批 1', status: 'active' });
        writeFileSync(join(mainDir, 'notes.md'), '会话公共笔记');

        await harness.chat.say({ text: '记一下', author: HUMAN });
        const batchDir = join(taskDir, 'repo', 'batch-1');
        await waitFor(() => existsSync(join(batchDir, '.git')));
        expect(harness.chat.mounts.isMounted('repo:batch-1')).toBe(true);

        // 轮边界自动存档：主仓里的 notes.md 已进 HEAD
        const tracked = execFileSync('git', ['-C', mainDir, 'ls-files'], { encoding: 'utf8' });
        expect(tracked).toContain('notes.md');
        // 上下文里的挂载值能看见这棵树（文件名列进来了；watch 回调是异步的，等它重算）
        await waitFor(() => {
            const values = harness.chat.mounts.values() as Record<string, { files: string[] }>;
            return values['repo:main']?.files.includes('notes.md') === true;
        });
    });
});
