// tests/check-set.test.ts —— 本地 check 与 CI check 必须是**同一套护栏**（Work #332 u1）。
//
// 为什么值得单独测（2027-01-01 事故）：本地 `./sha.sh check fast` 绿、CI `check all` 红
// （check-docs 状态行 / 手抄数字），打回一轮。根因不止一个：
//   · `check all --changed` 用的是 changed-plan.mjs 里**另一份手写护栏表**——缺 16 条护栏
//     （check-docs / check-kb / ui-tokens / async-await …）⇒ 本地按改动裁剪跑不到它们，CI 全量跑得到；
//   · `check fast` 与 `check all` 又是两套集合（fast 少跑 3 条慢护栏）；
//   · 护栏失败信息混在输出中间 + `| tail` 把退出码吃掉 ⇒ 人看着是绿的。
//
// 这里钉住的不变量：**一份护栏源**（scripts/check-guards.mjs）——
//   ① `check fast` 与 `check all` 跑同一组护栏（同源、无 fast 专属裁剪）；
//   ② `--changed` 只按「扫描根与改动集是否相交」裁剪，**不会因为漏登记而永远不跑**：
//      每条护栏要么随改动命中跑、要么永远跑（默认跑，跳过必须给出 why）。
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const GUARDS = join(repoRoot, 'scripts', 'check-guards.mjs');
const CHANGED_PLAN = join(repoRoot, 'scripts', 'changed-plan.mjs');

function runNode(script: string, args: readonly string[]): string {
    return execFileSync(process.execPath, [script, ...args], { cwd: repoRoot, encoding: 'utf8' });
}

/** 护栏清单（`--cmds`：全量 check 跑哪些命令，一行一条） */
function guardCmds(): string[] {
    return runNode(GUARDS, ['--cmds'])
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
}

/** `--changed` 算出来的计划（给一组变动文件） */
function planFor(files: readonly string[]): {
    guards: Array<{ id: string; script: string; run: boolean; why: string }>;
} {
    const out = runNode(CHANGED_PLAN, ['--json', '--files', ...files]);
    return JSON.parse(out) as { guards: Array<{ id: string; script: string; run: boolean; why: string }> };
}

describe('本地 check 与 CI 同一集合（check-guards 单源）', () => {
    it('护栏清单来自唯一真源：每条命令引用的脚本都真在', () => {
        const cmds = guardCmds();
        expect(cmds.length).toBeGreaterThan(10);
        for (const cmd of cmds) {
            const m = /scripts\/[\w.-]+\.(?:mjs|mts|sh)/.exec(cmd);
            expect(m, `护栏命令里必须有 scripts/… 路径：${cmd}`).not.toBeNull();
            expect(existsSync(join(repoRoot, m![0])), `${m![0]} 不存在`).toBe(true);
        }
    });

    it('check-docs / 慢护栏全在 check 集合里（fast 与 CI 同一套，不再少跑）', () => {
        const cmds = guardCmds().join('\n');
        expect(cmds).toContain('check-docs.mjs');
        // 原 fast 跳过的三条慢护栏（迁移闸门 e2e / 构建告警 / 规范总表）必须同属这一套
        expect(cmds).toContain('check-migration-gate.mjs');
        expect(cmds).toContain('check-build-warnings.mjs');
        expect(cmds).toContain('check-specs.mts');
    });

    it('只改 docs/plans 一篇稿时，--changed 也要跑 check-docs（漏登记 = 本地绿 CI 红）', () => {
        const plan = planFor(['docs/plans/2027-01-01-example.md']);
        const docs = plan.guards.find((g) => g.script.includes('check-docs.mjs'));
        expect(docs, 'changed-plan 里根本没有 check-docs 这条护栏').toBeDefined();
        expect(docs!.run).toBe(true);
    });

    it('单源对齐：check 集合里的每条护栏都在 --changed 的护栏表里（不许有手写表漏项）', () => {
        const cmds = guardCmds();
        const plan = planFor(['pkgs.ts/agent/agent/src/agent.ts']);
        const planned = new Set(plan.guards.map((g) => g.script));
        const missing = cmds
            .map((cmd) => /scripts\/[\w.-]+\.(?:mjs|mts|sh)/.exec(cmd)?.[0] ?? cmd)
            .filter((script) => !planned.has(script) && ![...planned].some((p) => p.includes(script)));
        expect(missing).toEqual([]);
    });
});
