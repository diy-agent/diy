// agent-guard.test.ts —— 「禁止 agent 自动重启 / 停止生产实例」的判据（#119，2026-12-16）。
//
// 事故：#108 的 bot 为了让新 build 的 UI 生效，在回合里反复 `diy2 web --restart --detach`
// （11:23–11:40 七次）—— 它寄居的正是那个 prod 进程：重启掐掉页面 WS（断连），也把它
// 自己的轮 SIGTERM 掉。规则 `rule/dev#instance-lifecycle` 早写着「重启留给用户手动」，
// 但没有机器判据。这里钉三件事：
//   ① agent（带 `DIY_AGENT_HOSTED` 标记）+ 生产根 → 拒（web / stop 两条道都拒）；
//   ② 人手动（无标记）+ 生产根 → 照常；
//   ③ agent + 非生产根（lab / test）→ 照常（agent 自由起停）。
// 另含标记本身的读写 + `webHandler` / `stop` handler 的拒绝接线（**不碰真进程**：
// 拒绝发生在探测 / stopOne 之前；放行那条用注入假的 probeMine 兜住）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { AGENT_HOSTED_ENV, isAgentHosted, markAgentHosted } from '../server/agent-hosted';
import { assertAgentProdLifecycleAllowed } from '../src/cli/prod-guard';
import { instanceHandlers } from '../src/cli/instance';
import { webHandler } from '../src/cli/web';

const moduleDir = join(import.meta.dirname, '..');
const marked = { [AGENT_HOSTED_ENV]: '1' } as NodeJS.ProcessEnv;

describe('assertAgentProdLifecycleAllowed（#119）', () => {
    it('agent（带标记）+ 生产根 → web / stop 都拒，错误里说清是禁止 agent 操作生产', () => {
        for (const action of ['web', 'stop'] as const) {
            expect(() => assertAgentProdLifecycleAllowed({ action, touchesProd: true, env: marked })).toThrow(
                /禁止 agent/,
            );
        }
    });

    it('人手动（无标记）+ 生产根 → 放行', () => {
        expect(() => assertAgentProdLifecycleAllowed({ action: 'web', touchesProd: true, env: {} })).not.toThrow();
    });

    it('agent + 非生产根（touchesProd=false：lab / test）→ 放行', () => {
        expect(() => assertAgentProdLifecycleAllowed({ action: 'web', touchesProd: false, env: marked })).not.toThrow();
    });

    it('标记：markAgentHosted 写 1，isAgentHosted 只认 1', () => {
        const env: NodeJS.ProcessEnv = {};
        expect(isAgentHosted(env)).toBe(false);
        markAgentHosted(env);
        expect(env[AGENT_HOSTED_ENV]).toBe('1');
        expect(isAgentHosted(env)).toBe(true);
        expect(isAgentHosted({ [AGENT_HOSTED_ENV]: '0' })).toBe(false);
    });
});

describe('CLI 接线：拒绝发生在任何探测 / stopOne 之前', () => {
    const prev = process.env[AGENT_HOSTED_ENV];

    afterEach(() => {
        if (prev === undefined) delete process.env[AGENT_HOSTED_ENV];
        else process.env[AGENT_HOSTED_ENV] = prev;
    });

    it('webHandler：带标记 + 生产根 → 直接拒（不探活也不拉新进程）', async () => {
        process.env[AGENT_HOSTED_ENV] = '1';
        await expect(webHandler(moduleDir)({ input: { restart: true } })).rejects.toThrow(/禁止 agent/);
    });

    it('instance.stop：带标记 + 缺省目标是生产根 → 拒', async () => {
        process.env[AGENT_HOSTED_ENV] = '1';
        const dir = mkdtempSync(join(tmpdir(), 'diy2-instance-guard-'));
        try {
            const handlers = instanceHandlers({
                moduleDir,
                dir,
                probeMine: async () => null,
            });
            await expect(handlers.instance.stop({ input: {} })).rejects.toThrow(/禁止 agent/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
