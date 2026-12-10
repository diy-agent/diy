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
    it('OpenAI image_url data URL 也不进摘要', () => {
        const record = digestRequest({
            messages: [
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: '看图' },
                        {
                            type: 'image_url',
                            image_url: { url: `data:image/png;base64,${'A'.repeat(2_000_000)}` },
                        },
                    ],
                },
            ],
        });
        expect(record.bytes).toBeLessThan(10_000);
        expect(JSON.stringify(record)).not.toContain('data:image/png;base64');
    });

    it('file part 的二进制不进摘要/预览（避免把图片再序列化一遍）', () => {
        const record = digestRequest({
            messages: [
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: '看图' },
                        { type: 'file', mediaType: 'image/png', filename: 'x.png', data: 'A'.repeat(2_000_000) },
                    ],
                },
            ],
        });
        expect(record.bytes).toBeLessThan(10_000);
        expect(JSON.stringify(record)).not.toContain('AAAAAAAAAAAAAAAA');
    });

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

    it('system 按小节切开（才能说清「是 units 那节变了」）', () => {
        const system = ['# 指令', '你是助手', '# dirs', '~/git/diy/diy', '# units', 'u136'].join('\n');
        const record = digestRequest({ system, messages });
        const chunks = record.segments.find((s) => s.kind === 'system')!.systemChunks!;
        expect(chunks.map((c) => c.label)).toEqual(['指令', 'dirs', 'units']);
    });

    it('工具按大小排序（最大的排前面，人才知道该瘦哪个）', () => {
        const record = digestRequest({
            messages,
            tools: { small: 'a', big: 'x'.repeat(500) },
        });
        const tools = record.segments.find((s) => s.kind === 'tools')!.tools!;
        expect(tools[0]!.name).toBe('big');
    });

    it('wire 形的工具取 `function.name`（不是下标）', () => {
        // 上游收到的形状就长这样（`@ai-sdk/openai-compatible` 实测）：名字在 `function.name`。
        // 旧实现只读顶层 `name` ⇒ 整张清单退回 `[0]` `[1]`，等于看不到哪个工具在吃字节。
        const record = digestRequest({
            messages,
            tools: [
                { type: 'function', function: { name: 'unit_add', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'bash', parameters: { type: 'object' } } },
            ],
        });
        const tools = record.segments.find((s) => s.kind === 'tools')!.tools!;
        expect(tools.map((t) => t.name).sort()).toEqual(['bash', 'unit_add']);
    });

    it('认不出的工具形状退回下标（至少能看出这里有个工具）', () => {
        const record = digestRequest({ messages, tools: [{}, { name: '' }] });
        const tools = record.segments.find((s) => s.kind === 'tools')!.tools!;
        expect(tools.map((t) => t.name).sort()).toEqual(['[0]', '[1]']);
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

describe('字节数是真 UTF-8 字节，不是字符数（2026-12-06 修正）', () => {
    // 为什么单独锁这条：第一版用 `.length`（UTF-16 code unit），中文只算 1 个。
    // 后果是**只会低估**——越中文越乐观，而且与上游按真字节折算的 token 对不上账。
    // 34 房要拿这些数做脱敏阈值，所以这条必须有测试钉住。
    it('中文 4 字 = 12 字节（不是 4）', () => {
        const record = digestRequest({
            at: 1,
            system: '中文测试',
            messages: [],
        });
        const system = record.segments.find((s) => s.kind === 'system')!;
        expect(system.bytes).toBe(12);
    });

    it('消息段也是真字节', () => {
        const record = digestRequest({
            at: 1,
            messages: [{ role: 'user', content: '你好' }],
        });
        const messages = record.segments.find((s) => s.kind === 'messages')!;
        // 「你好」6 字节 + JSON 结构（role/content 等），总之远大于字符数
        expect(messages.bytes).toBeGreaterThan(6);
        const first = messages.messages![0]!;
        // 单条消息按 content 内容算真字节（字符串直接量，不加 JSON 引号）
        expect(first.bytes).toBe(Buffer.byteLength('你好', 'utf8'));
    });

    it('纯 ASCII 时字节数 == 字符数（对照，证明不是乱翻倍）', () => {
        const record = digestRequest({ at: 1, system: 'abcdef', messages: [] });
        expect(record.segments.find((s) => s.kind === 'system')!.bytes).toBe(6);
    });

    it('system 小节也按真字节', () => {
        const record = digestRequest({
            at: 1,
            system: '# 中文标题\n内容也是中文',
            messages: [],
        });
        const system = record.segments.find((s) => s.kind === 'system')!;
        const chunks = system.systemChunks!;
        expect(chunks.length).toBeGreaterThan(0);
        const total = chunks.reduce((n, c) => n + c.bytes, 0);
        // 小节加起来 ≈ 整段（含换行分割的边界，允许小差）
        expect(Math.abs(total - system.bytes)).toBeLessThanOrEqual(chunks.length);
    });
});

// ── u50：本地存全文（用户 2026-12-10「本机显示要与实际发出对得上」）──────────
//
// 判据：
//   F1 打开 `fullText` ⇒ 原文一字不差地带在记录上（system / messages / tools）
//   F2 缺省不带（纯计算场景不该被正文拖累）
//   F3 超本地上限 ⇒ 优先保 system，缺的那段进 `fullTextNote`（半截正文比没有更坏）

describe('F1/F2/F3 本地全文副本', () => {
    const input = {
        at: 1,
        system: '你是「diy」。\nhelp:\n  about: 观测',
        messages: [{ role: 'user', content: '你好' }],
        tools: { bash: { description: 'run' } },
    };

    it('F1 打开后原文一字不差', () => {
        const record = digestRequest(input, { fullText: true });
        expect(record.fullText?.system).toBe(input.system);
        expect(record.fullText?.messages).toEqual(input.messages);
        expect(record.fullText?.tools).toEqual(input.tools);
        expect(record.fullTextNote).toBeUndefined();
    });

    it('F2 缺省不带全文', () => {
        expect(digestRequest(input).fullText).toBeUndefined();
    });

    it('F3 预算只够 system ⇒ 消息 / 工具缺失并写清原因', () => {
        const record = digestRequest(input, { fullText: true, fullTextMaxBytes: 40 });
        expect(record.fullText?.system).toBe(input.system);
        expect(record.fullText?.messages).toBeUndefined();
        expect(record.fullTextNote).toContain('messages');
    });
});
