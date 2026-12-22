// llm-content.test.ts —— 请求构成 + 正文捕获的硬性质。
//
// 锁四件事（每件都对应一次真实的踩坑）：
//   1. **字节是 UTF-8 真字节，不是 `.length`** —— 46 房那套用 `.length`，中文低估 3 倍，
//      拿它做阈值 / 计费对账会算错（他们自己发现并告知）。
//   2. **工具名从 `function.name` 挖** —— ai-sdk 请求体里 tools 是数组，`tool.name` 恒空，
//      46 房实测 span 里显示成 `[4]` `[13]`。
//   3. **开关三级裁决** —— `DIY2_OTEL_CONTENT` > 标准 semconv 变量 > 按 `DIY_ENV`；
//      关着时正文键**一个都不出现**（能靠「键在不在」直接判）。
//   4. **system 从 messages 里挑出来就必须剔除** —— 否则同一段算两遍。

import { describe, expect, it } from 'vitest';

import {
    chunkCountOfSystem,
    contentCapturePlanOf,
    digestRequestBody,
    capturePlanOf,
    digestRequest,
    fingerprint,
    outputAttributesOf,
    outputMessagesOf,
    requestAttributesOf,
} from '@diy-agent/agent';

const ON = { enabled: true, maxChars: 4000, maxMessages: 60, maxBytes: 8192 };
const OFF = { enabled: false, maxChars: 4000, maxMessages: 60, maxBytes: 8192 };

describe('contentCapturePlanOf：开关三级裁决', () => {
    it('DIY2_OTEL_CONTENT 最高优先（能压过标准变量与环境缺省）', async () => {
        expect(contentCapturePlanOf({ DIY2_OTEL_CONTENT: '1', DIY_ENV: 'production' }).enabled).toBe(true);
        expect(contentCapturePlanOf({ DIY2_OTEL_CONTENT: '0', DIY_ENV: 'development' }).enabled).toBe(false);
    });

    it('其次认标准 semconv 变量', async () => {
        expect(
            contentCapturePlanOf({ OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: 'true', DIY_ENV: 'production' })
                .enabled,
        ).toBe(true);
        expect(
            contentCapturePlanOf({
                OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: 'false',
                DIY_ENV: 'development',
            }).enabled,
        ).toBe(false);
    });

    it('都没表态就按环境推：development / test 开，其余（含没设）关', async () => {
        expect(contentCapturePlanOf({ DIY_ENV: 'development' }).enabled).toBe(true);
        expect(contentCapturePlanOf({ DIY_ENV: 'test' }).enabled).toBe(true);
        expect(contentCapturePlanOf({ DIY_ENV: 'production' }).enabled).toBe(false);
        // 「没设」= 生产口径（与 apps/diy2/server/config.ts 一致：缺省 production）
        expect(contentCapturePlanOf({}).enabled).toBe(false);
    });

    it('认不出的值当成没表态（不静默变成开）', async () => {
        expect(
            contentCapturePlanOf({ OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: 'maybe', DIY_ENV: 'production' })
                .enabled,
        ).toBe(false);
    });

    it('上限可覆盖，非法值回落缺省', async () => {
        expect(contentCapturePlanOf({ DIY2_OTEL_CONTENT_MAX_CHARS: '50' }).maxChars).toBe(50);
        expect(contentCapturePlanOf({ DIY2_OTEL_CONTENT_MAX_CHARS: '0' }).maxChars).toBe(4000);
        expect(contentCapturePlanOf({ DIY2_OTEL_CONTENT_MAX_CHARS: 'abc' }).maxChars).toBe(4000);
    });
});

describe('digestRequest：字节必须是 UTF-8 真字节', () => {
    // 这条是整个文件最重要的断言：`'中文测试'.length === 4`，但真字节是 12。
    it('中文按 3 字节/字算（不是 .length）', async () => {
        const digest = digestRequest({ system: '中文测试', messages: [] }, OFF);
        expect(digest.composition.system.bytes).toBe(12);
        // 字符数并列给出，避免再有人把两个数混谈
        expect(digest.composition.system.chars).toBe(4);
    });

    it('ASCII 两者相等（对照）', async () => {
        const digest = digestRequest({ system: 'abcd', messages: [] }, OFF);
        expect(digest.composition.system.bytes).toBe(4);
        expect(digest.composition.system.chars).toBe(4);
    });

    it('三段之和 = 总字节', async () => {
        const digest = digestRequest(
            { system: '中文', messages: [{ role: 'user', content: '你好' }], tools: [{ type: 'function' }] },
            OFF,
        );
        const c = digest.composition;
        expect(c.totalBytes).toBe(c.system.bytes + c.tools.bytes + c.messages.bytes);
    });
});

describe('digestRequest：构成永远有，正文看开关', () => {
    it('开关关着：只有构成键，没有 gen_ai.input.messages', async () => {
        const attrs = requestAttributesOf(
            digestRequest({ system: 's', messages: [{ role: 'user', content: 'u' }] }, OFF),
        );
        expect(attrs['diy2.request.bytes']).toBeGreaterThan(0);
        expect(attrs['gen_ai.input.messages']).toBeUndefined();
    });

    it('开关关着：system_hash 仍是真的（不是空串的 sha256）', async () => {
        // 曾经的 bug：`fingerprint(digest.systemText ?? '')` —— 内容关时 systemText 是 undefined，
        // 于是每条 span 都报空串的 sha256（`e3b0c44298fc`），「system 变了没」在最需要它的
        // 模式（只带元数据）下恒为「没变」。
        const empty = fingerprint('');
        const a = requestAttributesOf(digestRequest({ system: '甲乙丙', messages: [] }, OFF));
        const b = requestAttributesOf(digestRequest({ system: '甲乙丙丁', messages: [] }, OFF));
        expect(a['diy2.request.system_hash']).toBe(fingerprint('甲乙丙'));
        expect(a['diy2.request.system_hash']).not.toBe(empty);
        expect(a['diy2.request.system_hash']).not.toBe(b['diy2.request.system_hash']);
    });

    it('开关开着：带 semconv 形状的正文', async () => {
        const attrs = requestAttributesOf(
            digestRequest({ system: 's', messages: [{ role: 'user', content: 'u' }] }, ON),
        );
        const raw = attrs['gen_ai.input.messages'];
        expect(typeof raw).toBe('string');
        const parsed = JSON.parse(String(raw)) as { role: string; parts: { type: string; content: string }[] }[];
        expect(parsed[0]?.role).toBe('user');
        expect(parsed[0]?.parts[0]).toEqual({ type: 'text', content: 'u' });
    });

    it('正文超上限会截断并标出丢了多少', async () => {
        const plan = { enabled: true, maxChars: 3, maxMessages: 60, maxBytes: 8192 };
        const digest = digestRequest({ messages: [{ role: 'user', content: 'abcdefgh' }] }, plan);
        const parsed = JSON.parse(String(digest.inputMessages)) as { parts: { content: string }[] }[];
        expect(parsed[0]?.parts[0]?.content).toBe('abc…(+5 chars)');
    });

    it('消息条数超上限会补一条省略说明', async () => {
        const plan = { enabled: true, maxChars: 4000, maxMessages: 2, maxBytes: 8192 };
        const messages = Array.from({ length: 5 }, (_, i) => ({ role: 'user', content: `m${String(i)}` }));
        const parsed = JSON.parse(String(digestRequest({ messages }, plan).inputMessages)) as { role: string }[];
        // 2 条真消息 + 1 条省略说明
        expect(parsed).toHaveLength(3);
    });

    it('图像 / 附件换成占位，二进制不进 span', async () => {
        const digest = digestRequest(
            { messages: [{ role: 'user', content: [{ type: 'image', image: 'BIG_BINARY' }] }] },
            ON,
        );
        expect(String(digest.inputMessages)).not.toContain('BIG_BINARY');
        expect(String(digest.inputMessages)).toContain('"type":"image"');
    });
});

describe('digestRequestBody：system 从 messages 里挑出后必须剔除', () => {
    it('从 messages 挑 system，且不重复计入 messages 段', async () => {
        const digest = digestRequestBody(
            {
                messages: [
                    { role: 'system', content: '你是助手' },
                    { role: 'user', content: 'hi' },
                ],
            },
            ON,
        );
        expect(digest?.composition.system.chars).toBe(4);
        expect(digest?.composition.messages.count).toBe(1); // 只剩 user
        // 正文里也不该再有那条 system
        const parsed = JSON.parse(String(digest?.inputMessages)) as { role: string }[];
        expect(parsed.map((m) => m.role)).toEqual(['user']);
    });

    it('顶层 system 与列表 system **合并**（不能二选一：那会漏算字节）', async () => {
        // 旧实现是 `top ?? listSystem`，于是「两者同时存在」时列表里那段既不在 system 段、
        // 也不在 messages 段 —— `diy2.request.bytes` 直接漏算（实测 12 vs 真实 192）。
        const digest = digestRequestBody(
            {
                system: '顶层',
                messages: [
                    { role: 'system', content: '列表里' },
                    { role: 'user', content: 'u' },
                ],
            },
            ON,
        );
        expect(digest?.systemText).toBe('顶层\n列表里');
        // 必须**两段都算进** system 字节
        expect(digest?.composition.system.bytes).toBe(Buffer.byteLength('顶层\n列表里', 'utf8'));
        // 列表里的 system 仍然要从 messages 里剔除（不能重复计）
        expect(digest?.composition.messages.count).toBe(1);
    });

    it('不是聊天请求体（没有 messages 也没有 system）⇒ 不记', async () => {
        expect(digestRequestBody({ foo: 1 }, ON)).toBeUndefined();
        expect(digestRequestBody(null, ON)).toBeUndefined();
    });
});

describe('工具名从 function.name 挖（46 房的已知缺陷）', () => {
    it('ai-sdk 数组形状：名字在 tools[i].function.name', async () => {
        const digest = digestRequestBody(
            {
                messages: [{ role: 'user', content: 'u' }],
                tools: [
                    { type: 'function', function: { name: 'read_file', parameters: {} } },
                    { type: 'function', function: { name: 'write_file', parameters: {} } },
                ],
            },
            OFF,
        );
        // 构成里个数要对（名字本身不进属性，靠这条保证没把数组当空）
        expect(digest?.composition.tools.count).toBe(2);
        expect(digest?.composition.tools.bytes).toBeGreaterThan(0);
    });

    it('老形状 {name: def} 也兜住', async () => {
        const digest = digestRequestBody(
            { messages: [{ role: 'user', content: 'u' }], tools: { echo: { description: 'x' } } },
            OFF,
        );
        expect(digest?.composition.tools.bytes).toBeGreaterThan(0);
    });
});

describe('outputMessagesOf / outputAttributesOf', () => {
    it('开关开着才带 gen_ai.output.messages', async () => {
        expect(outputAttributesOf('说完了', 'stop', ON)['gen_ai.output.messages']).toBeDefined();
        expect(outputAttributesOf('说完了', 'stop', OFF)['gen_ai.output.messages']).toBeUndefined();
    });

    it('空输出不带（不发一条空消息冒充「说了话」）', async () => {
        expect(outputMessagesOf('', 'stop', ON)).toBeUndefined();
    });

    it('形状是 semconv 的 assistant 消息', async () => {
        const parsed = JSON.parse(String(outputMessagesOf('答', 'stop', ON))) as {
            role: string;
            parts: { type: string; content: string }[];
            finish_reason?: string;
        }[];
        expect(parsed[0]?.role).toBe('assistant');
        expect(parsed[0]?.parts[0]?.content).toBe('答');
        expect(parsed[0]?.finish_reason).toBe('stop');
    });
});

describe('字节预算（Logfire 单条超 5 KB 会提醒）', () => {
    const smallBudget = { enabled: true, maxChars: 100000, maxMessages: 100, maxBytes: 200 };

    it('超预算时从最老的开始丢，并明说丢了几条', async () => {
        const messages = Array.from({ length: 30 }, (_, i) => ({
            role: 'user',
            content: `第${String(i)}条 ${'填充'.repeat(20)}`,
        }));
        const raw = String(digestRequest({ messages }, smallBudget).inputMessages);
        expect(Buffer.byteLength(raw, 'utf8')).toBeLessThan(600); // 不会无限涨
        expect(raw).toContain('条较早消息因字节预算未带上');
        // 保住的是**最近的**：最后一条必须在
        expect(raw).toContain('第29条');
    });

    it('单条大消息不会把整个预算吃干净（一次工具输出 300KB）', async () => {
        // 旧实现的 `kept.length > 0` 让它无条件收下第一条 —— 预算 8KB 也能打出 12KB 的 record
        const plan = { enabled: true, maxChars: 100000, maxMessages: 100, maxBytes: 8192 };
        const big = { role: 'user', content: '文'.repeat(100000) }; // ≈ 300KB UTF-8
        const raw = String(digestRequest({ messages: [big] }, plan).inputMessages);
        expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(8192);
    });

    it('小预算下也不会丢成空数组（必须留一条残的 + 一条说明）', async () => {
        const plan = { enabled: true, maxChars: 100000, maxMessages: 100, maxBytes: 300 };
        const messages = [{ role: 'user', content: '短' }];
        const raw = String(digestRequest({ messages }, plan).inputMessages);
        expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(300);
        expect(raw).toContain('短');
    });

    it('没超预算就原样全带（不无缘无故少消息）', async () => {
        const messages = [{ role: 'user', content: '短' }];
        const raw = String(digestRequest({ messages }, smallBudget).inputMessages);
        expect(raw).not.toContain('字节预算未带上');
    });

    it('输出正文也受字节预算管（中文只卡字数会超）', async () => {
        const plan = { enabled: true, maxChars: 100000, maxMessages: 60, maxBytes: 100 };
        const out = String(outputMessagesOf('中'.repeat(500), 'stop', plan));
        expect(Buffer.byteLength(out, 'utf8')).toBeLessThan(300);
    });
});

describe('辅助：指纹与小节切分', () => {
    it('指纹同内容相同、异内容不同，且是 12 位', async () => {
        expect(fingerprint('abc')).toBe(fingerprint('abc'));
        expect(fingerprint('abc')).not.toBe(fingerprint('abd'));
        expect(fingerprint('abc')).toHaveLength(12);
        // 锁算法：与旧 node:crypto 的 sha256('abc') 前缀一致（纯 JS 替身不许换口径）
        expect(fingerprint('abc')).toBe('ba7816bf8f01');
    });

    it('system 按 markdown 标题 / 加粗行切小节', async () => {
        const system = ['# 一', '内容', '## 二', '内容', '**三**', '内容'].join('\n');
        expect(chunkCountOfSystem(system)).toBe(3);
    });

    it('空 system 算 0 节', async () => {
        expect(chunkCountOfSystem('')).toBe(0);
    });
});

describe('capturePlanOf：捕获永远开（u47：本地要能看全文）', () => {
    it('生产环境也开 —— 外送要不要带正文是导出侧的事', async () => {
        const env = { DIY_ENV: 'production' };
        // 外送裁决仍然是「生产缺省关」
        expect(contentCapturePlanOf(env).enabled).toBe(false);
        // 捕获计划永远开着
        expect(capturePlanOf(env).enabled).toBe(true);
        // 显式关掉外送也不影响捕获
        expect(capturePlanOf({ ...env, DIY2_OTEL_CONTENT: '0' }).enabled).toBe(true);
    });

    it('预算仍可调（沿用的是同一组 env）', async () => {
        const plan = capturePlanOf({ DIY2_OTEL_CONTENT_MAX_CHARS: '50' });
        expect(plan.maxChars).toBe(50);
    });
});
