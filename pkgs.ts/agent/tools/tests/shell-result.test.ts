// tests/shell-result.test.ts
// 🎯 `slimBashHead`（2026-12-12）：发给**模型**的那一份结果头瘦身。
//
// 为什么钉死这几条：头是「怎么结束的」的唯一凭据，删错一个键模型就分不清
// 「没超时」和「超时了」（后者只能靠 `timed_out: true` 看出来，而 false 那条已被省略）。
// 所以：该删的（耗时 / 字节数 / false 值）一个不剩，该留的（ok / exit_code / cwd /
// truncated / 真值标记）一个不许动，正文逐字不变。

import { describe, expect, it } from 'vitest';

import { renderBashHead, slimBashHead } from '../src/shell/result.js';

const FULL = renderBashHead({
    ok: true,
    exit_code: 0,
    duration_ms: 2978,
    timeout_ms: 0,
    timed_out: false,
    killed: false,
    truncated: false,
    stdout_bytes: 125,
    stderr_bytes: 0,
    cwd: '/Users/ccc/git/diy/diy',
}) + 'hello\nworld\n';

describe('slimBashHead', () => {
    it('删掉模型用不上的：耗时 / 超时值 / 字节数 / false 值', () => {
        const slim = slimBashHead(FULL);
        expect(slim).not.toContain('duration_ms');
        expect(slim).not.toContain('timeout_ms');
        expect(slim).not.toContain('stdout_bytes');
        expect(slim).not.toContain('stderr_bytes');
        expect(slim).not.toContain('timed_out');
        expect(slim).not.toContain('killed');
    });

    it('留下的一个不少（ok / exit_code / cwd / truncated），正文逐字不变', () => {
        const slim = slimBashHead(FULL);
        expect(slim).toContain('ok: true');
        expect(slim).toContain('exit_code: 0');
        expect(slim).toContain('cwd: /Users/ccc/git/diy/diy');
        expect(slim).toContain('truncated: false');
        expect(slim.endsWith('\n---\nhello\nworld\n')).toBe(true);
        expect(slim.split('hello\nworld\n')[1]).toBe('');
    });

    it('真值标记不许删（否则「超时了 / 被杀了 / 被裁了」就看不见）', () => {
        const slim = slimBashHead(
            renderBashHead({
                ok: false,
                duration_ms: 120_000,
                timeout_ms: 120_000,
                timed_out: true,
                killed: true,
                truncated: true,
                stdout_bytes: 0,
                stderr_bytes: 0,
                cwd: '/tmp',
            }),
        );
        expect(slim).toContain('timed_out: true');
        expect(slim).toContain('killed: true');
        expect(slim).toContain('truncated: true');
        expect(slim).toContain('ok: false');
    });

    it('没有头（不是 bash 结果）⇒ 原样返回，绝不改正文', () => {
        expect(slimBashHead('plain output\n')).toBe('plain output\n');
        expect(slimBashHead('---\nduration_ms: 1\n')).toBe('---\nduration_ms: 1\n');
    });

    it('引号形式的 cwd（含空格）照原样保留引号：模型拿到的仍是合法 YAML', () => {
        const slim = slimBashHead(renderBashHead({ ok: true, duration_ms: 1, cwd: '/tmp/a b' }) + 'x\n');
        expect(slim).toContain('cwd: "/tmp/a b"');
        expect(slim).toContain('x\n');
    });
});
