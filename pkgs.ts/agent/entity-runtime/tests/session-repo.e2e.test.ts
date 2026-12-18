// session-repo.e2e.test.ts —— 会话仓的 bot 端到端实验（#134，真模型）。
//
// 只在 `SESSION_REPO_E2E=1` 时跑（真发请求、真花钱）：模型要能从 `vars.mounts['repo:main']`
// 读出主仓目录 → 用 write 工具把文件写进去 → 轮边界自动 commit → 目录树增量里能看见它。
// 模型用测试三件套：DIY_TEST_LLM_BASE_URL / DIY_TEST_LLM_KEY / DIY_TEST_LLM_MODEL。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { runAgent, type RunOptions } from '@diy-agent/agent';
import { testLlm } from '@diy-agent/test-llm';

import { clearWatchCache } from '../src/watch-cache';
import { makeChat, waitFor, BOT_A, HUMAN } from './support/harness';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'session-repo-e2e-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    clearWatchCache();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.env['SESSION_REPO_E2E'] !== '1')('会記仓 bot 端到端（真模型）', () => {
    it('模型把文件写进会话主仓 → 轮边界自动 commit → 挂载树看见它', async () => {
        const { model } = testLlm();
        const taskDir = tmp();
        const spec = {
            id: 'chat:repo-e2e',
            type: 'task' as const,
            data: { title: '会话仓 e2e', taskDir },
            botId: BOT_A.id,
        };
        const harness = makeChat({
            spec,
            cwd: taskDir,
            run: async function* (input: RunOptions) {
                yield* runAgent({ ...input, model });
            },
        });
        const mainDir = join(taskDir, 'repo', 'main');

        await harness.chat.say({
            text:
                "你的会话主仓在上下文 vars.mounts['repo:main'] 里（dir 字段就是它的绝对路径）。" +
                '请用 write 工具在它下面创建 notes.md，内容写 hello from bot。写完用一句话确认。',
            author: HUMAN,
        });

        expect(existsSync(join(mainDir, 'notes.md'))).toBe(true);
        expect(readFileSync(join(mainDir, 'notes.md'), 'utf8')).toContain('hello from bot');

        // 轮边界自动 commit：notes.md 已在 HEAD 里
        const tracked = execFileSync('git', ['-C', mainDir, 'ls-files'], { encoding: 'utf8' });
        expect(tracked).toContain('notes.md');
        const log = execFileSync('git', ['-C', mainDir, 'log', '--oneline'], { encoding: 'utf8' });
        expect(log).toContain('auto-save');

        // 挂载值（上下文里的目录树）也能看见它
        await waitFor(() => {
            const values = harness.chat.mounts.values() as Record<string, { files: string[] }>;
            return values['repo:main']?.files.includes('notes.md') === true;
        }, 3000);
    }, 240_000);
});
