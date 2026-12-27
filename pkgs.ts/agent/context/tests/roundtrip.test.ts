import { describe, expect, it } from 'vitest';

import {
    applyUdiff,
    applyUpdateChanges,
    diffValues,
    normalizeUdiff,
    unifiedDiffLines,
    type UpdateChange,
} from '../src/updates';

/** 生成一段有行号的中文长文（行行足够长，能触发 udiff 阈值） */
function docOf(lines: number): string {
    return Array.from({ length: lines }, (_, i) => `第 ${i + 1} 行：这是一行足够长的正文内容，用来触发行级 diff 判断。`).join('\n');
}

function diffOf(prev: unknown, next: unknown): UpdateChange[] {
    const out: UpdateChange[] = [];
    diffValues(prev, next, [], out);
    return out;
}

describe('udiff（jsdiff 版）：边界', () => {
    it('多 hunk：两处相隔很远的改动 → 两个 @@ 头，各自行数正确', () => {
        const prev = docOf(40);
        const next = prev
            .replace('第 3 行：这是一行足够长的正文内容，用来触发行级 diff 判断。', '第 3 行：改过 A。')
            .replace('第 35 行：这是一行足够长的正文内容，用来触发行级 diff 判断。', '第 35 行：改过 B。');
        const lines = unifiedDiffLines(prev, next);
        expect(lines).not.toBeNull();
        const heads = lines!.filter((l) => l.startsWith('@@'));
        expect(heads).toHaveLength(2);
        // 每个头里的旧/新行数必须与实际行数一致（上下文 3 行 + 各 1 行增删 = 4 旧 / 4 新）
        for (const head of heads) expect(head).toMatch(/^@@ -\d+,\d+ \+\d+,\d+ @@$/);
        expect(applyUdiff(prev, lines!)).toBe(next);
    });

    it('行数上限：超过 UDIFF_MAX_LINES 退回整值（返回 null）', () => {
        const prev = docOf(5001);
        const next = prev.replace('第 1 行：', '第 1 行（改）：');
        expect(unifiedDiffLines(prev, next)).toBeNull();
        // 没超上限的能出 udiff
        const small = docOf(10);
        expect(unifiedDiffLines(small, small.replace('第 1 行：', '第 1 行（改）：'))).not.toBeNull();
    });

    it('尾换行差异：末尾多/少一个 \\n 仍可 round-trip', () => {
        const base = docOf(8);
        const prev = `${base}\n`;
        const next = base;
        const lines = unifiedDiffLines(prev, next);
        expect(lines).not.toBeNull();
        expect(applyUdiff(prev, lines!)).toBe(next);
        // 反方向（加了尾换行）同样可行
        const back = unifiedDiffLines(next, prev);
        expect(back).not.toBeNull();
        expect(applyUdiff(next, back!)).toBe(prev);
    });

    it('CRLF 文本也能 round-trip', () => {
        const prev = docOf(10).replace(/\n/g, '\r\n');
        const next = prev.replace('第 5 行：这是一行足够长的正文内容，用来触发行级 diff 判断。', '第 5 行：改过的新内容。');
        const lines = unifiedDiffLines(prev, next);
        expect(lines).not.toBeNull();
        expect(applyUdiff(prev, lines!)).toBe(next);
    });

    it('改动太大（diff 不比整值短）→ 退回 set（null）', () => {
        const prev = docOf(6);
        const next = docOf(6).split('\n').map((l) => `${l} 补充说明`).join('\n');
        // 几乎每行都改：udiff 的行数必然 >= 整值
        expect(unifiedDiffLines(prev, next)).toBeNull();
    });
});

describe('udiff 归一 + 应用', () => {
    it('normalizeUdiff：行数组原样；含 \\n 的字符串按行拆', () => {
        const lines = ['@@ -1,2 +1,2 @@', ' a', '-b', '+c'];
        expect(normalizeUdiff(lines)).toEqual(lines);
        expect(normalizeUdiff(lines.join('\n'))).toEqual(lines);
    });

    it('applyUdiff 接受字符串写法（与行数组等价）', () => {
        const prev = docOf(20);
        const next = prev.replace('第 5 行：这是一行足够长的正文内容，用来触发行级 diff 判断。', '第 5 行：新内容。');
        const lines = unifiedDiffLines(prev, next)!;
        expect(applyUdiff(prev, lines.join('\n'))).toBe(next);
    });

    it('上下文对不上（拿别的文本去套）→ null（不偷偷改坏）', () => {
        const prev = docOf(20);
        const next = prev.replace('第 5 行：', '第 5 行（改）：');
        const lines = unifiedDiffLines(prev, next)!;
        const other = docOf(8).replace('第 5 行：', '第 5 行（别的世界）：');
        expect(applyUdiff(other, lines)).toBeNull();
    });

    it('格式坏（不是 @@ 头 / 未知前缀）→ null', () => {
        expect(applyUdiff('a\nb', ['not a hunk'])).toBeNull();
        expect(applyUdiff('a\nb', ['@@ -1,2 +1,2 @@', '?what'])).toBeNull();
    });
});

describe('round-trip：diffValues → applyUpdateChanges == next', () => {
    const cases: Array<{ name: string; prev: unknown; next: unknown }> = [
        { name: '对象字段改 / 加 / 删', prev: { a: 1, b: { c: 'x' }, d: true }, next: { a: 2, b: { c: 'x', e: '新' } } },
        { name: '数组缩短', prev: { list: [1, 2, 3] }, next: { list: [1] } },
        { name: '数组追加', prev: { list: [1, 2] }, next: { list: [1, 2, { id: 'n', text: '新条目' }] } },
        { name: '数组中间替换', prev: { list: ['a', 'b', 'c'] }, next: { list: ['a', 'B', 'c'] } },
        { name: '长文本小改（udiff）', prev: { body: docOf(12) }, next: { body: docOf(12).replace('第 6 行：这是一行足够长的正文内容，用来触发行级 diff 判断。', '第 6 行：改成短的。') } },
        { name: '长文本被改得面目全非（set）', prev: { body: docOf(6) }, next: { body: '整段重写' } },
        { name: '深层嵌套 + 中文字符', prev: { 批: { 条目: [{ 标题: '甲', 正文: '一'.repeat(40) }] } }, next: { 批: { 条目: [{ 标题: '乙', 正文: '二'.repeat(40) }] } } },
    ];

    for (const c of cases) {
        it(c.name, () => {
            const changes = diffOf(c.prev, c.next);
            expect(applyUpdateChanges(c.prev, changes)).toEqual(c.next);
        });
    }

    it('随机文本（固定种子）打出来的 diff 都能应用回去', () => {
        let seed = 42;
        const rnd = (): number => {
            seed = (seed * 1103515245 + 12345) % 0x80000000;
            return seed / 0x80000000;
        };
        const line = (): string => `第${Math.floor(rnd() * 999)}行：${'内容'.repeat(1 + Math.floor(rnd() * 6))}`;
        for (let round = 0; round < 30; round++) {
            const n = 5 + Math.floor(rnd() * 20);
            const prev = Array.from({ length: n }, line).join('\n');
            const next = Array.from({ length: n }, line).join('\n');
            const changes = diffOf({ text: prev }, { text: next });
            expect(applyUpdateChanges({ text: prev }, changes)).toEqual({ text: next });
        }
    });
});
