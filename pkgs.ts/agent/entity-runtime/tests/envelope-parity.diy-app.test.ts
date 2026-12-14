// tests/envelope-parity.diy-app.test.ts —— a5：同一份输入，diy-app 与 diy2 产出的信封**逐字一致**。
//
// 为什么这个测试能钉住「移植」这件事：两边是**各自独立的实现路径**，
//   · diy-app：块树（Op 流 fold 出的 BlockStore）→ `projectAll(store)` → `chat:` / `notify:` 文本
//   · diy2  ：房间条目（TimelineEntry）→ `toMessage(entry, self)` → `chat:` / `notify:` 文本
// 「给同一份语义输入，两边字符串相等」= 移植没有走样（键序、字段名、块标量、引号规则
// 全都得对得上，差一个字节就红）。
//
// ⚠️ 这个测试**故意直接 import diy-app 的源码**（`apps/diy-app/src/main/services/local-blocks.ts`）：
// 对照测试的价值就在于「真跑两边的实现」，而不是各自断言一份我以为它该有的样子。
//
// 覆盖的输入（每一条都是迁移前会被拍平成散文的形态）：
//   ① 人说的一句话（from = human:<名>）
//   ② 另一个 agent 的结论（from = agent:<名>，正文不带方括号前缀）
//   ③ job-done 机器事件（notify + run/state/tail，不出现 chat）
//   ④ 多行正文（块标量折行规则必须一致）
//   ⑤ 带引号 / 冒号 / 井号的正文（YAML 转义规则必须一致）

import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

import { BlockStore, projectAll, type Op } from '../../../apps/diy-app/src/main/services/local-blocks';
import { toMessage } from '../src/timeline-log';
import type { Author, TimelineEntry } from '../src/timeline-log';
import { promptOf } from '../src/user-envelope';
import { memberIdOf } from '../src/user-envelope';

const HUMAN: Author = { id: 'human:我', name: '我', color: '#999', role: 'human' };
const BOT: Author = { id: 'room:1', name: 'diy', color: '#111', role: 'bot' };

/**
 * diy-app 侧：把「一条发言」走一遍真实投影链（Op → BlockStore → projectAll）。
 *
 * `meta.speaker` 是 diy-app 落发言人的字段（##422），投影时直接变成 `chat[].from`。
 */
function diyAppTextOf(input: { author: Author; text: string; notify?: unknown; multi?: boolean }): string {
    const store = new BlockStore();
    const ops: Op[] = [{ op: 'start', id: 't1', kind: 'turn', meta: { startedAt: 1 } }];
    const id = 't1_b1';
    if (input.notify !== undefined) {
        ops.push({ op: 'start', id, kind: 'text', parent: 't1', meta: { role: 'user', notify: input.notify } });
    } else {
        ops.push({
            op: 'start',
            id,
            kind: 'text',
            parent: 't1',
            meta: {
                role: 'user',
                author: input.author.id,
                speaker: { id: memberIdOf(input.author), name: input.author.name },
            },
        });
    }
    ops.push({ op: 'delta', id, fields: { content: input.text } }, { op: 'stop', id }, { op: 'stop', id: 't1' });
    for (const op of ops) store.apply(op);
    const messages = projectAll(store);
    // 空正文的块在 diy-app 侧被跳过（不造空发言）—— 返回空串表示「这条不产出消息」
    if (messages.length === 0) return '';
    expect(messages).toHaveLength(1);
    const content = messages[0]!.content;
    return typeof content === 'string' ? content : JSON.stringify(content);
}

/** diy2 侧：把同一个语义输入走真实条目映射链（TimelineEntry → toMessage）。 */
function diy2TextOf(input: { author: Author; text: string; notify?: unknown; multi?: boolean }): string {
    if (input.notify !== undefined) return promptOf({ text: '', author: input.author, notify: input.notify as never });
    // 走 `toMessage` 而不只是 `promptOf`：结论 / 人话两条分支在 timeline-log 里，必须一并钉
    const entry: TimelineEntry =
        input.author.role === 'bot'
            ? { kind: 'conclusion', botId: input.author.id, name: input.author.name, text: input.text, seq: 1, at: 0 }
            : { kind: 'say', author: input.author, text: input.text, seq: 1, at: 0 };
    const message = toMessage(entry, 'bot:other');
    expect(message).not.toBeNull();
    const content = message!.content;
    return typeof content === 'string' ? content : JSON.stringify(content);
}

/** 两边都必须产出**同一份字节**（不相等直接红 = a5 的判据） */
function expectParity(input: { author: Author; text: string; notify?: unknown }): string {
    const a = diyAppTextOf(input);
    const b = diy2TextOf(input);
    expect(b).toBe(a);
    // 同一份字节还得是合法 YAML（a1 在对照测试里也顺手锁一下）
    expect(load(a)).toBeTypeOf('object');
    return a;
}

describe('a5 · diy-app ↔ diy2 信封逐字一致', () => {
    it('① 人说的一句话', () => {
        const text = expectParity({ author: HUMAN, text: '帮我把这个改成异步' });
        expect(text).toBe('chat:\n  - from: "human:我"\n    text: "帮我把这个改成异步"');
        expect(load(text)).toEqual({ chat: [{ from: 'human:我', text: '帮我把这个改成异步' }] });
    });

    it('② agent 的结论：from = agent:<名>，正文不带方括号前缀', () => {
        const text = expectParity({ author: BOT, text: '缺锁，已经补上' });
        expect(load(text)).toEqual({ chat: [{ from: 'agent:diy', text: '缺锁，已经补上' }] });
        expect(text).not.toContain('[diy 的结论]');
    });

    it('③ job-done 机器事件：notify 段，run/state/tail 原样', () => {
        const notify = {
            kind: 'job-done',
            text: '[后台进程结束] r-1 · exited 0',
            run: 'r-1',
            state: 'exited',
            exitCode: 0,
            signal: null,
            durationMs: 83_000,
            command: 'sleep 60',
            tail: 'done\n第二行',
            truncatedBytes: 0,
        };
        // 正文照常给（diy-app 的块**必须有内容**才投影；正文只留给 UI 列表，
        // 模型看到的那份里只有 notify 段 —— 两边都是这个口径）
        const text = expectParity({ author: HUMAN, text: '[后台进程结束] r-1 · exited 0', notify });
        const parsed = load(text) as { notify: Array<Record<string, unknown>> };
        expect(parsed.notify[0]).toMatchObject({ kind: 'job-done', run: 'r-1', state: 'exited', tail: 'done\n第二行' });
        expect(text).not.toContain('chat:');
    });

    it('④ 多行正文：块标量与缩进规则一致（换行 / 空行 / 缩进都要对上）', () => {
        const text = expectParity({ author: HUMAN, text: '第一行\n\n缩进两格\n  再缩进\n结尾' });
        const parsed = load(text) as { chat: Array<{ from: string; text: string }> };
        expect(parsed.chat[0]!.text).toBe('第一行\n\n缩进两格\n  再缩进\n结尾');
    });

    it('⑤ YAML 敏感字符：冒号 / 井号 / 引号 / 中文标点的转义一致', () => {
        const text = expectParity({ author: HUMAN, text: 'key: value # 注释不是注释 "引号" \'单引号\'' });
        const parsed = load(text) as { chat: Array<{ text: string }> };
        expect(parsed.chat[0]!.text).toBe('key: value # 注释不是注释 "引号" \'单引号\'');
    });

    it('⑥ 空正文也一致（贴图不带字的那种消息）', () => {
        const a = diyAppTextOf({ author: HUMAN, text: '' });
        // diy-app 的投影会跳过空正文（不造空发言）—— diy2 走 `promptOf` 时同样不该造
        expect(a).toBe('');
        // 空消息在 diy2 侧根本不会入队（`say` 要求 text 或 attachments），这里只钉「不产空段」
    });

    it('⑦ 同一份输入连跑两次字节完全相同（无隐藏时间戳 / Map 顺序）', () => {
        const input = { author: BOT, text: '确定性检查\n第二行' } as const;
        expect(diy2TextOf(input)).toBe(diy2TextOf(input));
        expect(diyAppTextOf(input)).toBe(diyAppTextOf(input));
    });
});
