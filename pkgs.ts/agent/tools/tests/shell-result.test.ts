// tests/shell-result.test.ts
// 🎯 结果头字段口径（2026-12-22 用户定）：常驻 `ok` / `exit_code` / `duration_ms` / `truncated`，
// 异常位 `timed_out` / `killed` / `signal` 只在 true / 有值时出现（缺席即正常）；
// `cwd` 不写（调用参数里已有），`timeout_ms` / `stdout_bytes` / `stderr_bytes` 删。
//
// 为什么钉死这几条：头是「怎么结束的」的唯一凭据，少一个键模型就分不清
// 「没超时」和「超时了」（后者只能靠 `timed_out: true` 看出来）。

import { describe, expect, it } from 'vitest';

import { markBashTruncated, renderBashHead } from '../src/shell/result.js';

describe('renderBashHead（字段口径）', () => {
    it('常驻字段：ok / exit_code / duration_ms / truncated，顺序固定；删掉的字段一个不剩', () => {
        const text =
            renderBashHead({ ok: true, exit_code: 0, duration_ms: 2978, truncated: false }) + 'hello\nworld\n';
        expect(text).toBe(
            '---\nok: true\nexit_code: 0\nduration_ms: 2978\ntruncated: false\n---\nhello\nworld\n',
        );
        expect(text).not.toContain('cwd');
        expect(text).not.toContain('timeout_ms');
        expect(text).not.toContain('stdout_bytes');
        expect(text).not.toContain('stderr_bytes');
        expect(text).not.toContain('timed_out');
        expect(text).not.toContain('killed');
        expect(text).not.toContain('signal');
    });

    it('异常位只在 true / 有值时出现（timed_out / killed / signal）', () => {
        const timeout = renderBashHead({
            ok: false,
            duration_ms: 120_000,
            timed_out: true,
            truncated: { offset: 200, size: 15_600, resume: 'toolout/call_1.txt' },
        });
        expect(timeout).toContain('timed_out: true');
        expect(timeout).toContain('truncated:\n  offset: 200\n  size: 15600\n  resume: toolout/call_1.txt');
        expect(timeout).not.toContain('killed');
        expect(timeout).not.toContain('signal');

        const killed = renderBashHead({ ok: false, duration_ms: 5, killed: true, signal: 'SIGKILL', truncated: false });
        expect(killed).toContain('killed: true');
        expect(killed).toContain('signal: SIGKILL');
        expect(killed).toContain('truncated: false');
    });

    it('exit_code 缺席时整行省略（超时 / 取消 / 命令没跑起来）', () => {
        const head = renderBashHead({ ok: false, duration_ms: 1, truncated: false });
        expect(head).toBe('---\nok: false\nduration_ms: 1\ntruncated: false\n---\n');
    });
});

describe('markBashTruncated（#334 u3：truncated: { offset, size, resume }，字符口径）', () => {
    it('把 truncated 改写成对象（offset 换算成正文口径），正文逐字不动', () => {
        const text = renderBashHead({ ok: true, exit_code: 0, duration_ms: 3, truncated: false }) + 'body\n';
        const bodyStart = text.indexOf('\n---\n') + 5;
        // gap 是「原 text（含头）」字符口径：bodyStart + 2 → 正文里 offset = 2
        const marked = markBashTruncated(text, { gap: { offset: bodyStart + 2, size: 3 }, resume: '/abs/x.txt' });
        expect(marked).toContain('truncated:\n  offset: 2\n  size: 3\n  resume: /abs/x.txt');
        expect(marked).not.toContain('truncated: false');
        expect(marked.endsWith('\n---\nbody\n')).toBe(true);
        // 其余头字段逐字不动
        expect(marked.startsWith('---\nok: true\nexit_code: 0\nduration_ms: 3\n')).toBe(true);
    });

    it('没有 resume 就不写 resume 行；老的 truncated 块可被整块替换', () => {
        const body = renderBashHead({ ok: true, exit_code: 0, duration_ms: 3, truncated: false }) + 'body\n';
        const first = markBashTruncated(body, { gap: { offset: body.length, size: 1 }, resume: 'a.txt' });
        const second = markBashTruncated(first, { gap: { offset: first.length - 1, size: 2 } });
        expect(second).toContain('truncated:\n  offset: ');
        expect(second).toContain('size: 2');
        expect(second).not.toContain('resume');
    });

    it('没有头 ⇒ 原样返回，绝不改正文', () => {
        expect(markBashTruncated('plain output\n', { gap: { offset: 0, size: 1 } })).toBe('plain output\n');
    });
});
