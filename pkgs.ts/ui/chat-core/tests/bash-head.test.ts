// tests/bash-head.test.ts — 拆「YAML 头 + 正文」（UI 侧解析）
import { describe, expect, it } from 'vitest';

import { factOf, fmtBytes, fmtDuration, parseBashHead } from '../src/bash-head';

const SAMPLE = `---
ok: true
exit_code: 0
duration_ms: 2978
truncated: false
---
hello
world
`;

describe('parseBashHead', () => {
    it('拆出头字段与正文（正文逐字，含结尾换行）', () => {
        const view = parseBashHead(SAMPLE);
        expect(view).toBeDefined();
        expect(view?.fields.ok).toBe('true');
        expect(view?.fields.exit_code).toBe('0');
        expect(view?.fields.duration_ms).toBe('2978');
        expect(view?.body).toBe('hello\nworld\n');
    });

    it('没有头 ⇒ undefined（调用方退回整段显示）', () => {
        expect(parseBashHead('plain output')).toBeUndefined();
        expect(parseBashHead('---\nok: true\n')).toBeUndefined();
    });

    it('空正文也解析得出来', () => {
        expect(parseBashHead('---\nok: true\n---\n')?.body).toBe('');
    });

    it('引号形式的标量（含空格）还原成裸值 —— 卡片上不带那对引号', () => {
        // 头里今天没有带空格的字段（cwd 已删，2026-12-22），但解析规则保留
        const view = parseBashHead('---\nok: true\nsignal: "SIG KILL"\n---\n');
        expect(view?.fields.signal).toBe('SIG KILL');
    });

    it('正文外置时只有预览开头：照样拆得出头，body 是截断后的那段', () => {
        // preview.head 就是原文的前 N 字符：头 + body 的开头（没结尾）
        const head = '---\nok: true\nexit_code: 0\n---\n前半段'; 
        const view = parseBashHead(head);
        expect(view?.fields.exit_code).toBe('0');
        expect(view?.body).toBe('前半段');
    });

    it('真值标记留着（卡片要把「超时 / 被杀 / 被截断」画成 chips）', () => {
        const view = parseBashHead('---\nok: false\ntimed_out: true\ntruncated: true\n---\n');
        expect(view?.fields.ok).toBe('false');
        expect(view?.fields.timed_out).toBe('true');
        expect(view?.fields.truncated).toBe('true');
        expect(parseBashHead('---\nok: false\nkilled: true\n---\n')?.fields.killed).toBe('true');
    });
});

describe('事实行文案', () => {
    it('耗时 / 字节数按人看的单位', () => {
        expect(fmtDuration(900)).toBe('900ms');
        expect(fmtDuration(2978)).toBe('3.0s');
        expect(fmtDuration(123_000)).toBe('2m 3s');
        expect(fmtBytes(125)).toBe('125 B');
        expect(fmtBytes(2048)).toBe('2 KB');
        expect(fmtBytes(3 * 1024 * 1024)).toBe('3.0 MB');
    });

    it('缺字段 / 空串 ⇒ 不给', () => {
        expect(factOf({}, 'exit_code')).toBeUndefined();
        expect(factOf({ exit_code: '' }, 'exit_code')).toBeUndefined();
        expect(factOf({ exit_code: '1' }, 'exit_code')).toBe('1');
    });
});
