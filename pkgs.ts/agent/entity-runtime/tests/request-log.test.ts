// request-log.test.ts —— 每请求的摘要与 diff（u142 / u144）
//
// 这份测试要钉住三件事：
//   ① 摘要**不存全文**（只留 80 字预览）—— 不然一天几个 G，还会抄走用户原话；
//   ② 指纹能真的判断「变没变」（相同内容两次请求，同一段 hash 必须一样）；
//   ③ diff 能指出**哪一条消息 / 哪一节 system** 变了 —— 这是用户要的「表现出变更」。

import { describe, expect, it } from 'vitest';

import { diffRequests, digestRequest } from '../src/request-log';

const messages = [
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '看一下这个文件' },
];

describe('digestRequest：记结构不记全文', () => {
    it('三段齐全，顺序固定 system → tools → messages', () => {
        const record = digestRequest({
            system: '你是助手',
            messages,
            tools: { bash: { description: '跑命令' } },
        });
        expect(record.segments.map((s) => s.kind)).toEqual(['system', 'tools', 'messages']);
        expect(record.bytes).toBeGreaterThan(0);
    });

    it('**消息只留 80 字预览**（不抄全文）', () => {
        const long = 'x'.repeat(5000);
        const record = digestRequest({ messages: [{ role: 'user', content: long }] });
        const digest = record.segments.find((s) => s.kind === 'messages')!.messages![0]!;
        // 纯字符串按字符数记：正好 5000（不是 JSON 后的长度）
        expect(digest.bytes).toBe(5000);
        expect(digest.preview.length).toBeLessThanOrEqual(80);
        // 全文不在摘要里
        expect(JSON.stringify(record)).not.toContain(long);
    });

    it('同样的内容 → 同样的指纹（不然 diff 全是噪音）', () => {
        const a = digestRequest({ system: '同一段', messages });
        const b = digestRequest({ system: '同一段', messages });
        expect(a.segments.find((s) => s.kind === 'system')!.hash).toBe(
            b.segments.find((s) => s.kind === 'system')!.hash,
        );
        expect(a.segments.find((s) => s.kind === 'messages')!.hash).toBe(
            b.segments.find((s) => s.kind === 'messages')!.hash,
        );
    });

    it('内容变一个字 → 指纹就变', () => {
        const a = digestRequest({ system: '同一段', messages });
        const b = digestRequest({ system: '同一段。', messages });
        expect(a.segments.find((s) => s.kind === 'system')!.hash).not.toBe(
            b.segments.find((s) => s.kind === 'system')!.hash,
        );
    });

    it('system 按小节切开（才能说清「是 worktrees 那节变了」）', () => {
        const system = ['# 指令', '你是助手', '# worktrees', '46-dynamic-workflow', '# units', 'u136'].join('\n');
        const record = digestRequest({ system, messages });
        const chunks = record.segments.find((s) => s.kind === 'system')!.systemChunks!;
        expect(chunks.map((c) => c.label)).toEqual(['指令', 'worktrees', 'units']);
    });

    it('工具按大小排序（最大的排前面，人才知道该瘦哪个）', () => {
        const record = digestRequest({
            messages,
            tools: { small: 'a', big: 'x'.repeat(500) },
        });
        const tools = record.segments.find((s) => s.kind === 'tools')!.tools!;
        expect(tools[0]!.name).toBe('big');
    });

    it('没有 system / tools 就不占段（别画空段）', () => {
        const record = digestRequest({ messages });
        expect(record.segments.map((s) => s.kind)).toEqual(['messages']);
    });
});

describe('diffRequests：表现出变更', () => {
    const base = { system: '# 指令\n你是助手', tools: { bash: { d: '跑命令' } } };

    it('完全没变 → 三段都 same', () => {
        const a = digestRequest({ ...base, messages });
        const b = digestRequest({ ...base, messages });
        const diff = diffRequests(a, b);
        expect(diff.every((d) => d.kind === 'same')).toBe(true);
    });

    it('消息追加一条 → messages 段报 added，并说清是哪条', () => {
        const a = digestRequest({ ...base, messages });
        const b = digestRequest({ ...base, messages: [...messages, { role: 'tool', content: '结果在这' }] });
        const diff = diffRequests(a, b).find((d) => d.segment === 'messages')!;
        expect(diff.kind).toBe('changed');
        const items = diff.kind === 'changed' ? diff.items : [];
        expect(items).toHaveLength(1);
        expect(items[0]!.change).toBe('added');
        expect(items[0]!.label).toBe('tool#2');
        expect(items[0]!.preview).toContain('结果在这');
    });

    it('system 里只有一节变 → 只报那一节（不报整段）', () => {
        const a = digestRequest({ ...base, messages });
        const b = digestRequest({ ...base, messages, system: '# 指令\n你是助手\n# units\n变了' });
        // 这次 system 是后一段，base 的 system 少一节 —— 先构造同长度比
        const a2 = digestRequest({ ...base, messages, system: '# 指令\n你是助手\n# units\n没变' });
        const diff = diffRequests(a2, b).find((d) => d.segment === 'system')!;
        expect(diff.kind).toBe('changed');
        const items = diff.kind === 'changed' ? diff.items : [];
        expect(items).toHaveLength(1);
        expect(items[0]!.label).toBe('units');
        expect(items[0]!.change).toBe('modified');
        expect(a.segments).toBeDefined(); // 保留 a 的引用，说明它是「另一份」请求
    });

    it('这次没带 tools → 报 removed（不是静默忽略）', () => {
        const a = digestRequest({ ...base, messages });
        const b = digestRequest({ messages });
        const diff = diffRequests(a, b).find((d) => d.segment === 'tools')!;
        expect(diff.kind).toBe('removed');
    });

    it('字节差额能对账（-）', () => {
        const a = digestRequest({ messages });
        const b = digestRequest({ messages: messages.slice(0, 1) });
        const diff = diffRequests(a, b).find((d) => d.segment === 'messages')!;
        expect(diff.kind).toBe('changed');
        expect(diff.kind === 'changed' && diff.deltaBytes).toBeLessThan(0);
    });
});
