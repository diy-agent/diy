import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

import { assertWireContinuity, systemHash, volatileHits, type WireStep } from '../src/testing/wire';
import { toYaml } from '../src/wire-render.js';

const step = (system: string, messages: readonly unknown[]): WireStep => ({ system, messages });
const sys = { role: 'system', content: 'SYSTEM' };
const user = (text: string) => ({ role: 'user', content: text });

describe('assertWireContinuity：只允许尾部追加', () => {
    it('system 逐字不变 + 尾部追加一条 ⇒ 通过', () => {
        expect(() => assertWireContinuity(step('S', [sys]), step('S', [sys, user('U')]))).not.toThrow();
    });

    it('system 变了 ⇒ 失败（缓存整段失效）', () => {
        expect(() => assertWireContinuity(step('S', [sys]), step('S2', [sys]))).toThrow(/system 在段内变了/);
    });

    it('历史消息变了 ⇒ 失败（只允许追加）', () => {
        expect(() =>
            assertWireContinuity(step('S', [sys, user('A')]), step('S', [{ role: 'system', content: 'S2' }])),
        ).toThrow(/messages 变短了|第 1 条历史消息变了/);
    });

    it('一步追加多条 ⇒ 失败（增量应合成一条 user 信封）', () => {
        expect(() => assertWireContinuity(step('S', [sys]), step('S', [sys, user('a'), user('b')]))).toThrow(
            /追加了 2 条/,
        );
    });

    it('工具循环可显式放宽 maxAdded', () => {
        expect(() =>
            assertWireContinuity(step('S', [sys]), step('S', [sys, user('a'), user('b')]), { maxAdded: 2 }),
        ).not.toThrow();
    });
});

describe('volatileHits：system 里不该出现易变值', () => {
    it('时间戳 / 用量 / 花费命中；纯静态文本不命中', () => {
        expect(volatileHits('ok:\n  line: 2026-11-19T10:00:00')).toContain('ISO 时间戳');
        expect(volatileHits('vars:\n  usage: 10')).toContain('用量字段');
        expect(volatileHits('vars:\n  cost: 0.1')).toContain('花费字段');
        expect(volatileHits('帮助：这是一个稳定的说明')).toEqual([]);
    });

    it('systemHash 对同一串稳定', () => {
        expect(systemHash(step('S', []))).toBe(systemHash(step('S', [])));
    });
});

describe('plain scalar 的安全判据：正文里出现「冒号+空格」也必须能回读（u222 尾巴）', () => {
    /*
     * 2026-12-10 在生产副本上实测出来的：996 条老消息里 1 条正文是
     * `mise WARN  missing: bun@1.4.4` —— 它被原样写成 `text: mise WARN  missing: bun@1.4.4`，
     * 冒号+空格在 YAML 里就是映射，**整份信封解析失败**（模型收到一段坏 YAML）。
     * 任何「错误: xxx」形态的正文都中招。
     */
    const roundTrip = (value: string): unknown => load(toYaml({ text: value }, 0)) as unknown;

    it('含「: 」的正文加引号，回读仍是原文', () => {
        const text = 'mise WARN  missing: bun@1.4.4';
        expect(toYaml({ text }, 0)).toBe('text: "mise WARN  missing: bun@1.4.4"');
        expect(roundTrip(text)).toEqual({ text });
    });

    it('结尾是冒号 / 含「 #」 / 首尾空白 / 看似数字 —— 都加引号', () => {
        for (const text of ['注意:', 'a #b', ' 前后有空格 ', '123', '-3.5']) {
            expect(roundTrip(text)).toEqual({ text });
        }
    });

    it('安全的 plain scalar 保持不带引号（别为了安全把整份信封刷成引号）', () => {
        // `agent:legacy`：冒号后面不是空格 ⇒ 仍是合法 plain scalar（词表里的 from 常态）
        expect(toYaml({ from: 'agent:legacy' }, 0)).toBe('from: agent:legacy');
        expect(toYaml({ text: 'ok' }, 0)).toBe('text: ok');
        expect(toYaml({ text: '/tmp/a-b_c.ts' }, 0)).toBe('text: /tmp/a-b_c.ts');
        // 中文正文本来就带引号（plain 规则只放 ASCII 开头）—— 这里只要求回读恒等
        expect(roundTrip('把导出修一下')).toEqual({ text: '把导出修一下' });
    });
});

describe('YAML key 的安全判据：中文 / 非合法 plain key 加单引号（u82）', () => {
    it('中文 key（如技能名「挖WorkItem」）加单引号，回读恒等', () => {
        const text = toYaml({ skills: { 挖WorkItem: '挖WorkItem / 理解WorkItem' } }, 0);
        expect(text).toBe("skills:\n  '挖WorkItem': \"挖WorkItem / 理解WorkItem\"");
        expect(load(text)).toEqual({ skills: { 挖WorkItem: '挖WorkItem / 理解WorkItem' } });
    });

    it('保留字 / 数字形 key 也加引号；普通 ASCII key（含路径）保持不加引号', () => {
        const text = toYaml({ obj: { true: 'a', '123': 'b', '/Users/ccc/AGENTS.md': 'c', agent_md_chain: 'd' } }, 0);
        expect(text).toBe(
            // JS 对象把整数形 key 排最前（'123' 在 'true' 前）
            ["obj:", "  '123': b", "  'true': a", "  /Users/ccc/AGENTS.md: c", "  agent_md_chain: d"].join('\n'),
        );
        expect(load(text)).toEqual({ obj: { true: 'a', '123': 'b', '/Users/ccc/AGENTS.md': 'c', agent_md_chain: 'd' } });
    });
});
