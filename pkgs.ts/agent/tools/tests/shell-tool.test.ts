// tests/shell-tool.test.ts
// 🎯 ##515 第 1 步：`makeShellTool` 搬包之后——**工具语义在包内，宿主只挂账**。
//
// 这里钉四件事：
//   ① 前台执行把 runBash 的结果原样回给模型（YAML 头 + 正文）
//   ② 失败（有 stderr 的非零退出）必须**抛**（SDK 才会发 tool-error → UI 画 ✗ 且展开）
//   ③ 宿主没给 background 时：**参数与描述里那一句都不出现**（不告诉模型一个必然失败的选择）
//   ④ 宿主切面按顺序被调：audit(bash-start) → onSpawn → audit(bash-end) → onEnd

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';
import { makeShellTool, FALLBACK_SHELL, type ShellAuditEvent, type ShellCallInfo } from '../src/index.js';

/** 直接调工具的 execute（绕开 SDK）：入参与 ai-sdk 的 execute 同形 */
type Executable = {
    execute: (input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<unknown>;
    inputSchema: { shape: Record<string, unknown>; safeParse: (v: unknown) => { success: boolean } };
    description: string;
};

describe('makeShellTool（搬包后的工具语义，##515）', () => {
    it('① 前台执行：结果原样回给模型', async () => {
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: process.cwd(),
            limits: { bashTimeoutMs: 5_000 },
        }) as unknown as Executable;

        const out = String(await tool.execute({ command: 'echo hello-shell', cwd: process.cwd() }));
        expect(out.startsWith('---\n')).toBe(true);
        expect(out).toContain('hello-shell');
        expect(out).toContain('ok: true');
    });

    it('② 失败必须抛，且抛出的文本就是「YAML 头 + 正文」（不带 Error: 前缀）', async () => {
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: process.cwd(),
            limits: { bashTimeoutMs: 5_000 },
        }) as unknown as Executable;

        const err = await tool.execute({ command: 'echo boom >&2; exit 4', cwd: process.cwd() }).then(
            () => undefined,
            (e: unknown) => e,
        );
        expect(err).toBeDefined();
        // SDK 取模型文本走 error.toString()：必须是头开头的同一份（否则模型/UI 都 parse 不出头）
        const shown = String(err);
        expect(shown.startsWith('---\n')).toBe(true);
        expect(shown).toContain('ok: false');
        expect(shown).toContain('exit_code: 4');
        expect(shown).toContain('boom');
        expect(shown).not.toContain('Error: ');
        // 完整原文另存（ops / UI 用）
        expect((err as { toolResultText?: string }).toolResultText).toBe(shown);
    });

    it('③ 没有 background 能力：schema 不含 background，描述里也不提', () => {
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: process.cwd(),
            limits: { bashTimeoutMs: 1_000 },
        }) as unknown as Executable;

        expect(Object.keys(tool.inputSchema.shape)).toEqual(['description', 'command', 'cwd', 'timeout']);
        expect(tool.description).not.toContain('background: true');
    });

    it('③b 有 background 能力：参数与描述都在（文案照搬，不缩写）', () => {
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: process.cwd(),
            limits: { bashTimeoutMs: 1_000 },
            background: async () => '[已转后台] r-test',
        }) as unknown as Executable;

        expect(Object.keys(tool.inputSchema.shape)).toContain('background');
        expect(tool.description).toContain('不要轮询');
        expect(tool.description).toContain('stdin 已接 /dev/null');
    });

    it('④ 宿主切面按顺序被调（audit / onSpawn / onEnd）', async () => {
        const events: string[] = [];
        const calls: ShellCallInfo[] = [];
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: process.cwd(),
            limits: { bashTimeoutMs: 5_000 },
            audit: (e: ShellAuditEvent) => events.push(e.phase),
            onSpawn: (_pid, call) => calls.push(call),
            onEnd: (info) => events.push(`end:${info.pid !== undefined}:${info.toolCallId ?? ''}`),
        }) as unknown as Executable;

        await tool.execute({ command: 'echo audit', cwd: process.cwd() }, { toolCallId: 'call-1' });
        // 顺序与 diy-app 原实现一致：先摘登记（finally），再落 bash-end 审计
        expect(events[0]).toBe('bash-start');
        expect(events[1]).toBe('end:true:call-1');
        expect(events[2]).toBe('bash-end');
        expect(calls[0]?.toolCallId).toBe('call-1');
    });

    it('④b 宿主的 effectiveArgs 生效（与聊天显示同源）', async () => {
        let seen: unknown;
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: process.cwd(),
            limits: { bashTimeoutMs: 5_000 },
            effectiveArgs: (raw) => {
                seen = raw;
                return { command: raw.command, timeout: 0, background: false };
            },
        }) as unknown as Executable;

        await tool.execute({ command: 'true', timeout: 1500, cwd: process.cwd() });
        // `cwd` 必填（2026-12-12）：工具的生效参数里总有解析后的目录
        expect(seen).toEqual({ command: 'true', timeout: 1500, cwd: process.cwd() });
    });
});

describe('`cwd` 参数（2026-12-08 加；2026-12-12 收成必填）', () => {
    it('schema 里必填：缺 cwd / 空串都过不了校验', () => {
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: process.cwd(),
            limits: { bashTimeoutMs: 5_000 },
        }) as unknown as Executable;

        expect(tool.inputSchema.safeParse({ command: 'ls' }).success).toBe(false);
        expect(tool.inputSchema.safeParse({ command: 'ls', cwd: '' }).success).toBe(false);
        // description 必填（2026-12-12，对齐 dsh 的 bash 工具）：缺 / 空串都过不了 ——
        // 卡片靠它当标题，漏了等于卡片上没有「在干什么」
        expect(tool.inputSchema.safeParse({ command: 'ls', cwd: process.cwd() }).success).toBe(false);
        expect(tool.inputSchema.safeParse({ command: 'ls', cwd: process.cwd(), description: '' }).success).toBe(false);
        expect(
            tool.inputSchema.safeParse({ command: 'ls', cwd: process.cwd(), description: '列当前目录' }).success,
        ).toBe(true);
        // 不变量（tools-surface golden 也这么守）：**工具描述不许依赖 cwd** ——
        // 依赖了等于换个目录就冷启一次前缀缓存（tools 段排在 system 之前）。
        expect(tool.description).not.toContain(process.cwd());
        expect(tool.description).not.toContain('省略 = 房间目录');
        expect(tool.description).toContain('必填');
        // 给范例（2026-12-12 用户：工具帮助要带范例）—— **范例里必须含所有必填参数**：
        // 2026-12-12 真事故：范例只写了 command 与 cwd，模型照抄⇒ 漏 description ⇒ 整步被拒
        // （同一个模型在 25 步里踩了 4 次，dsh 那边的对策就是「说明里明说先写 description」）。
        // 但不能带真路径（同上：描述不许依赖 cwd），用占位符。
        expect(tool.description).toContain('调用范例');
        expect(tool.description).toContain('"cwd"');
        expect(tool.description).toContain('"description"');
        // 硬指令：与 dsh 的「Provide `description` before `command`」等价的一句
        expect(tool.description).toContain('先写 `description`');
    });

    it('绕开 schema 直接调（缺 cwd）：不执行、不回退，返回「工作目录必填」', async () => {
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: process.cwd(),
            limits: { bashTimeoutMs: 5_000 },
        }) as unknown as Executable;

        const out = String(await tool.execute({ command: 'echo should-not-run' }));
        expect(out).toContain('ok: false');
        expect(out).toContain('[工作目录必填]');
        expect(out).toContain(process.cwd());
        expect(out).not.toContain('should-not-run');
    });

    it('cwd 全是空白也算没给', async () => {
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: process.cwd(),
            limits: { bashTimeoutMs: 5_000 },
        }) as unknown as Executable;

        const out = String(await tool.execute({ command: 'echo x', cwd: '   ' }));
        expect(out).toContain('[工作目录必填]');
    });

    it('给了 cwd：命令就在那个目录里跑（头里不再写 cwd —— 2026-12-22）', async () => {
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: process.cwd(),
            limits: { bashTimeoutMs: 5_000 },
        }) as unknown as Executable;

        const out = String(await tool.execute({ command: 'pwd', cwd: '/tmp' }));
        expect(out).not.toContain('cwd:');
        // macOS 的 /tmp 是 /private/tmp 的符号链接：pwd 可能给任一个，两种都认
        expect(out).toMatch(/(^|\n)(\/tmp|\/private\/tmp)\s*$/m);
    });

    it('相对路径按房间目录解析（`~/` 也认）', async () => {
        const base = mkdtempSync(join(tmpdir(), 'shell-cwd-'));
        mkdirSync(join(base, 'sub'));
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: base,
            limits: { bashTimeoutMs: 5_000 },
        }) as unknown as Executable;

        const out = String(await tool.execute({ command: 'pwd', cwd: 'sub' }));
        // pwd 吐的是物理路径（macOS 的 /var → /private/var）：以 /sub 结尾即可
        expect(out).toMatch(/\/sub\s*$/m);
        rmSync(base, { recursive: true, force: true });
    });

    it('命令里又写 `cd X && …`：把 X 折进目录，真在那个目录里跑（2026-12-12）', async () => {
        const base = mkdtempSync(join(tmpdir(), 'shell-cd-'));
        const sub = join(base, 'sub');
        mkdirSync(sub);
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: base,
            limits: { bashTimeoutMs: 5_000 },
        }) as unknown as Executable;

        // 参数给的是房间目录（很多人就是填个常量），真正想去的是命令里的 sub
        const out = String(await tool.execute({ command: `cd ${sub} && pwd`, cwd: base }));
        expect(out).toContain(realpathSync(sub));
        // pwd 吐的是物理路径（macOS 的 /var → /private/var），两种都认
        expect(out).toContain(realpathSync(sub) + '\n');
        rmSync(base, { recursive: true, force: true });
    });

    it('cd 折出来但目录不存在：当场说清是那个目录（不是房间目录）', async () => {
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: process.cwd(),
            limits: { bashTimeoutMs: 5_000 },
        }) as unknown as Executable;

        const out = String(await tool.execute({ command: 'cd /definitely/not/here && ls', cwd: process.cwd() }));
        expect(out).toContain('[工作目录不可用]');
        expect(out).toContain('/definitely/not/here');
    });

    it('cwd 不存在：当场说清（不交给 spawn 报 ENOENT），且不改用别的目录跑', async () => {
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: process.cwd(),
            limits: { bashTimeoutMs: 5_000 },
        }) as unknown as Executable;

        const out = String(await tool.execute({ command: 'pwd', cwd: '/definitely/not/here' }));
        expect(out).toContain('ok: false');
        expect(out).toContain('[工作目录不可用]');
        expect(out).toContain('/definitely/not/here');
        expect(out).toContain('目录不存在');
    });

    it('cwd 是个文件：也说清是「不是目录」', async () => {
        const base = mkdtempSync(join(tmpdir(), 'shell-cwd-'));
        const file = join(base, 'a.txt');
        writeFileSync(file, 'x');
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: base,
            limits: { bashTimeoutMs: 5_000 },
        }) as unknown as Executable;

        const out = String(await tool.execute({ command: 'pwd', cwd: 'a.txt' }));
        expect(out).toContain('[工作目录不可用]');
        expect(out).toContain('不是目录');
        rmSync(base, { recursive: true, force: true });
    });

    it('后台模式把解析后的 cwd 交给宿主', async () => {
        const seen: Array<{ command: string; cwd?: string }> = [];
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: '/tmp',
            limits: { bashTimeoutMs: 5_000 },
            background: async (input) => {
                seen.push({ command: input.command, ...(input.cwd === undefined ? {} : { cwd: input.cwd }) });
                return '已转到后台：r-1';
            },
        }) as unknown as Executable;

        await tool.execute({ command: 'npm run dev', background: true, cwd: '/var' });
        expect(seen).toEqual([{ command: 'npm run dev', cwd: '/var' }]);
    });
});

describe('投递层：成功与失败走同一条流水线（截断落盘、同一份头）', () => {
    it('成功：宿主截断后的那一份就是发给模型的那一份（不再另做瘦身）', async () => {
        const seen: string[] = [];
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: process.cwd(),
            limits: { bashTimeoutMs: 5_000 },
            toModelOutput: (text) => {
                seen.push(text);
                return `${text}\n[已截断]`;
            },
        }) as unknown as Executable & {
            toModelOutput: (input: { toolCallId: string; output: unknown }) => Promise<{ value: string }>;
        };

        const full = await tool.execute({ command: 'echo hi', cwd: process.cwd(), description: '打招呼' });
        const { value } = await tool.toModelOutput({ toolCallId: 't1', output: full });

        expect(seen).toHaveLength(1);
        expect(seen[0]).toContain('duration_ms');
        expect(seen[0]).toContain('ok: true');
        expect(seen[0]).not.toContain('cwd');
        expect(value.endsWith('[已截断]')).toBe(true);
        expect(value).toContain('duration_ms');
    });

    it('失败：也过宿主截断；模型看截断版，toolResultText 留完整原文', async () => {
        const seen: string[] = [];
        const tool = makeShellTool(FALLBACK_SHELL, {
            cwd: process.cwd(),
            limits: { bashTimeoutMs: 5_000 },
            toModelOutput: (text) => {
                seen.push(text);
                return `${text}\n[已截断]`;
            },
        }) as unknown as Executable;

        const err = await tool
            .execute({ command: 'echo boom >&2; exit 4', cwd: process.cwd() }, { toolCallId: 'c9' })
            .then(
                () => undefined,
                (e: unknown) => e,
            );
        expect(seen).toHaveLength(1);
        expect(seen[0]).toContain('exit_code: 4');
        const shown = String(err);
        expect(shown.startsWith('---\n')).toBe(true);
        expect(shown.endsWith('[已截断]')).toBe(true);
        const full = (err as { toolResultText?: string }).toolResultText ?? '';
        expect(full.endsWith('[已截断]')).toBe(false);
        expect(full).toContain('boom');
    });
});
