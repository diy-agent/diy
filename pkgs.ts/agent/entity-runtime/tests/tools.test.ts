// tools.test.ts —— 房间工具（read / write / edit / bash）的边界。
//
// 只测 diy2 自己那一层：路径解析（不设边界）、唯一命中、失败抛异常（不是"返回失败字符串"）。
// 工具语义（读窗口 / 原子写 / diff / 退出码口径）已归 `@diy-agent/tools` 内核 ——
// 这里断言的是"房间拿到的就是内核那份"，不重复测内核的细节。

import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ToolSet } from 'ai';

import { canonicalToolsOf, describeToolsDiff, diffToolsDigest, toolsDigestOf, toolsFingerprintOf } from '@diy-agent/agent';
import { askStopWhen, buildChatTools, chatToolsStopWhen, DEFAULT_BASH_TIMEOUT_MS } from '../../chat-tools/src/index';
import { buildWorkTools } from '../../work-tools/src/index';
import { JOURNAL_KINDS } from '../src/db';

/** ToolSet 里的 execute 签名带 SDK 参数，测试只喂输入 */
type Executable = { execute: (input: unknown) => Promise<unknown> };

function toolOf(tools: ReturnType<typeof buildChatTools>, name: string): Executable {
    return tools[name] as unknown as Executable;
}

let dir = '';

beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'diy2-tools-'));
});

afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
});

describe('工具集规范化与指纹（缓存前缀）', () => {
    // 2026-12-20 真事故（#1166）：工具包拆分后装配顺序变了（内容逐字相同）→ tools 段 sha 变了
    // → 服务商缓存前缀整段失效（20413 132k tokens 全价未命中）。这里钉两件：
    //   · 指纹跟着**顺序**走（以前对键 sort 过 → 顺序变了指纹不变 → 漏登 known-reset）；
    //   · canonicalToolsOf 排序后，不同装配顺序产出同一份前缀。
    const mk = (name: string): ToolSet[string] =>
        ({ description: name, inputSchema: { toJSONSchema: () => ({ type: 'object' }) } }) as unknown as ToolSet[string];

    it('原始指纹对顺序敏感：a→b 与 b→a 不同', async () => {
        const ab = { a: mk('a'), b: mk('b') } as ToolSet;
        const ba = { b: mk('b'), a: mk('a') } as ToolSet;
        expect(toolsFingerprintOf(ab)).not.toBe(toolsFingerprintOf(ba));
    });

    it('canonicalToolsOf 规范化为按名字升序：不同装配顺序指纹一致', async () => {
        const ab = { a: mk('a'), b: mk('b') } as ToolSet;
        const ba = { b: mk('b'), a: mk('a') } as ToolSet;
        expect(Object.keys(canonicalToolsOf(ba) ?? {})).toEqual(['a', 'b']);
        expect(toolsFingerprintOf(canonicalToolsOf(ab))).toBe(toolsFingerprintOf(canonicalToolsOf(ba)));
    });

    it('toolsDigestOf / diffToolsDigest：说清楚「哪个工具变了」（诊断用；不进去指纹判据）', () => {
        const before = { a: mk('a'), b: mk('b') } as ToolSet;
        const added = { a: mk('a'), b: mk('b'), c: mk('c') } as ToolSet;
        const changed = { a: mk('a2'), b: mk('b') } as ToolSet;
        const removed = { b: mk('b') } as ToolSet;
        // 逐工具摘要跟内容走，与插入顺序无关
        expect(toolsDigestOf(before)).toEqual(toolsDigestOf({ b: mk('b'), a: mk('a') } as ToolSet));
        expect(describeToolsDiff(diffToolsDigest(toolsDigestOf(before), toolsDigestOf(added)))).toBe('新增 c');
        expect(describeToolsDiff(diffToolsDigest(toolsDigestOf(before), toolsDigestOf(changed)))).toBe('改了 a');
        expect(describeToolsDiff(diffToolsDigest(toolsDigestOf(before), toolsDigestOf(removed)))).toBe('删了 a');
        expect(describeToolsDiff(diffToolsDigest(toolsDigestOf(before), toolsDigestOf(before)))).toBe('');
        // 没存过逐工具摘要（老盘）→ 不比它、不报错
        expect(describeToolsDiff(diffToolsDigest(undefined, toolsDigestOf(before)))).toBe('新增 a、b');
    });
});

describe('房间工具', () => {
    it('write → read：内容落盘，读回来带行号', async () => {
        const tools = buildChatTools({ cwd: dir, shell: false });
        const written = String(
            await toolOf(tools, 'write').execute({ path: 'notes/a.txt', content: '第一行\n第二行\n第三行' }),
        );
        // 内核的写回执：一行摘要 + unified diff（以前那份移植只回一句"已写入"）
        expect(written).toContain('新建');
        expect(written).toContain('+第一行');

        const text = String(await toolOf(tools, 'read').execute({ path: 'notes/a.txt' }));
        expect(text).toContain('共 3 行');
        expect(text).toContain('1: 第一行');
        expect(text).toContain('3: 第三行');
        expect(await readFile(join(dir, 'notes/a.txt'), 'utf8')).toBe('第一行\n第二行\n第三行');
    });

    // 房间目录**不是**可写范围（2026-11-21 用户裁，与内核 / diy1 同口径）：任务在 git worktree 里时
    // 文件就在房间目录之外，拦了只能退回 bash 写、绕开 diff 摘要与审计。这条是契约变更的正面证据 ——
    // 防有人把护栏又加回去。
    it('房间外路径不拦：绝对路径与 ../ 都照常读写（房间目录只是相对路径基准）', async () => {
        const outside = await mkdtemp(join(tmpdir(), 'diy2-tools-outside-'));
        try {
            const tools = buildChatTools({ cwd: dir, shell: false });
            const target = join(outside, 'far.txt');

            const written = String(await toolOf(tools, 'write').execute({ path: target, content: '外面' }));
            expect(written).toContain('新建');
            expect(String(await toolOf(tools, 'read').execute({ path: target }))).toContain('1: 外面');

            await toolOf(tools, 'edit').execute({
                path: target,
                edits: [{ oldText: '外面', newText: '改过' }],
            });
            expect(await readFile(target, 'utf8')).toBe('改过');

            // 相对路径的 `../` 同样放行（不再有"越界"这回事）
            const up = `../${outside.split('/').pop() ?? ''}/far.txt`;
            expect(String(await toolOf(tools, 'read').execute({ path: up }))).toContain('改过');
        } finally {
            await rm(outside, { recursive: true, force: true });
        }
    });

    it('edit：唯一命中才改，多处命中要 replaceAll', async () => {
        const tools = buildChatTools({ cwd: dir, shell: false });
        await toolOf(tools, 'write').execute({ path: 'b.txt', content: 'a\nb\na\n' });

        await expect(
            toolOf(tools, 'edit').execute({ path: 'b.txt', edits: [{ oldText: 'a', newText: 'x' }] }),
        ).rejects.toThrow(/出现 2 次/);

        await toolOf(tools, 'edit').execute({
            path: 'b.txt',
            edits: [{ oldText: 'a', newText: 'x', replaceAll: true }],
        });
        expect(await readFile(join(dir, 'b.txt'), 'utf8')).toBe('x\nb\nx\n');
    });

    it('edit 未命中 → 抛错（不当成正常结果）', async () => {
        const tools = buildChatTools({ cwd: dir, shell: false });
        await toolOf(tools, 'write').execute({ path: 'c.txt', content: 'hello' });
        await expect(
            toolOf(tools, 'edit').execute({ path: 'c.txt', edits: [{ oldText: 'nope', newText: 'x' }] }),
        ).rejects.toThrow(/找不到/);
    });

    it('bash 缺省带执行预算（不是"不设超时"）：值抄 diy1 的 300s', async () => {
        // 回归钉子：这里曾经是 `?? 0`（= 不限），一条卡死的命令能把整轮挂到人来看，
        // 而步数刹车管不到它。要放开只能显式传 0。
        expect(DEFAULT_BASH_TIMEOUT_MS).toBe(300_000);
    });

    it('bash：在房间目录执行，退出码与输出都在结果里', async () => {
        const tools = buildChatTools({ cwd: dir, shell: true, bashTimeoutMs: 10_000 });
        // cwd 必填（2026-12-12）：绕开 schema 直调 execute 也要给
        const out = String(await toolOf(tools, 'bash').execute({ command: 'pwd && echo hi', cwd: dir }));
        expect(out).toContain('exit_code: 0');
        expect(out).toContain('hi');
        // cwd 打的是 realpath（macOS 的 /var → /private/var），别拿构造时的字符串硬比
        expect(out).toContain(await realpath(dir));
    });

    it('ask 停轮等回答：调用后立刻返回回执（回执说明本轮停住），提问同时推到界面', async () => {
        const { AskGate } = await import('../src/ask');
        const seen: Array<{ questions: Array<{ question: string; options?: unknown }> }> = [];
        const gate = new AskGate({ request: (request) => seen.push(request), settle: () => undefined });
        const tools = buildChatTools({ cwd: dir, shell: false, ask: gate });

        const out = String(
            await toolOf(tools, 'ask').execute({
                question: '先做哪个？',
                options: [
                    { value: 'a', label: '方案 A' },
                    { value: 'b', label: '方案 B' },
                ],
            }),
        );

        expect(seen.map((request) => request.questions[0]?.question)).toEqual(['先做哪个？']);
        // 回执告诉模型"发出去了、本轮停在这一步、别自己猜"
        expect(out).toContain('提问已展示给用户');
        expect(out).toContain('本轮已停在这一步');
        // 挂起中，答案还没来
        expect(gate.pendingCount()).toBe(1);
    });

    it('ask 全链路：工具立即返回 → 用户之后作答 → 回答交给房间投递（带 owner）', async () => {
        const { AskGate } = await import('../src/ask');
        const settled: Array<{ askId: string; text?: string; owner?: string }> = [];
        const gate = new AskGate({
            request: () => undefined,
            settle: (request, result, owner) =>
                settled.push({ askId: request.askId, text: result.answer?.answers[0]?.values?.join(','), owner }),
        });
        const tools = buildChatTools({ cwd: dir, shell: false, ask: gate, askOwner: 'chat:1' });

        const out = String(
            await toolOf(tools, 'ask').execute({
                question: '先做哪个？',
                options: [
                    { value: 'test_first', label: '先做测试' },
                    { value: 'feature_first', label: '先做功能' },
                ],
            }),
        );
        expect(out).toContain('新的用户消息');
        expect(settled).toEqual([]);

        const askId = gate.list()[0]!.askId;
        expect(gate.answer(askId, { answers: [{ id: 'q1', values: ['test_first'] }] })).toEqual({ ok: true });
        expect(settled).toEqual([{ askId, text: 'test_first', owner: 'chat:1' }]);
        expect(gate.pendingCount()).toBe(0);
    });

    it('ask_cancel：agent 撤回未结提问（卡片失效、不通知自己），撤回后可重新提问', async () => {
        const { AskGate } = await import('../src/ask');
        const settled: Array<{ askId: string; result: unknown }> = [];
        const gate = new AskGate({
            request: () => undefined,
            settle: (request, result) => settled.push({ askId: request.askId, result }),
        });
        const tools = buildChatTools({ cwd: dir, shell: false, ask: gate, askOwner: 'chat:1' });
        await toolOf(tools, 'ask').execute({ question: '先做哪个？' });
        expect(gate.pendingCount()).toBe(1);

        const out = String(await toolOf(tools, 'ask_cancel').execute({ reason: '信息不够，先查一下' }));
        expect(out).toContain('已撤回 1 张未结提问');
        expect(gate.pendingCount()).toBe(0);
        expect(settled).toEqual([
            { askId: expect.any(String), result: { cancelled: true, reason: '信息不够，先查一下' } },
        ]);
        // 没有未结时再撤：如实说没有
        expect(String(await toolOf(tools, 'ask_cancel').execute({}))).toContain('当前没有未结的提问');
    });

    it('askStopWhen：ask 发出提问 → 本轮停在这一步；ask 失败（没问成）→ 不停', async () => {
        const step = (toolName: string, output: unknown) => ({
            steps: [{ toolResults: [{ toolName, output }] }],
        });
        expect(askStopWhen(step('ask', '提问已展示给用户：「选哪个？」') as never)).toBe(true);
        expect(askStopWhen(step('ask', '没问成：一题都没给') as never)).toBe(false);
        expect(askStopWhen(step('bash', 'ok') as never)).toBe(false);
        // chatToolsStopWhen 是 RunStopWhen，允许异步（引擎 await 它）——2026-12-18 测试写下时还是同步的
        await expect(chatToolsStopWhen(step('ask', '提问已展示给用户：「选哪个？」') as never)).resolves.toBe(true);
    });

    it('describeAnswer：只填自由输入、什么都没勾，那段文字必须带上（不能变成"没有选任何选项"）', async () => {
        const { describeAnswer } = await import('../src/ask');
        const request = {
            askId: 'ask-1',
            questions: [
                {
                    id: 'q1',
                    question: '先做哪个？',
                    kind: 'choice' as const,
                    options: [
                        { value: 'a', label: '方案 A' },
                        { value: 'b', label: '方案 B' },
                    ],
                },
            ],
            at: 0,
        };
        const only = (answer: { values?: string[]; text?: string }) => ({ answers: [{ id: 'q1', ...answer }] });

        expect(describeAnswer(request, only({ values: [], text: '我还是没想明白，先改成异步吧' }))).toBe(
            '我还是没想明白，先改成异步吧',
        );
        expect(describeAnswer(request, only({ values: ['b'], text: '顺便说一句' }))).toBe(
            '方案 B（b）；补充：顺便说一句',
        );
        // label 和 value 一样时不重复：`json（json）` 只是噪音
        expect(
            describeAnswer(
                {
                    ...request,
                    questions: [
                        {
                            id: 'q1',
                            question: '日志格式？',
                            kind: 'choice' as const,
                            options: [
                                { label: 'json', value: 'json' },
                                { label: '文本', value: 'text' },
                            ],
                        },
                    ],
                },
                only({ values: ['json', 'text'] }),
            ),
        ).toBe('json、文本（text）');
        // 表单里的补充文字同样不能丢
        expect(
            describeAnswer(
                {
                    ...request,
                    questions: [
                        {
                            id: 'q1',
                            question: '填一下发版信息',
                            kind: 'form' as const,
                            fields: [{ name: 'title', label: '标题', type: 'text' }],
                        },
                    ],
                },
                only({ fields: { title: '发版' }, text: '别改版本号' }),
            ),
        ).toBe('- 标题：发版\n补充：别改版本号');

        // 文字题：只有空白（或干脆没有 text）时要说“空”，不能拼出「回答提问「…」：」后面什么都没有
        const textAsk = {
            ...request,
            questions: [{ id: 'q1', question: '随便说说', kind: 'text' as const }],
        };
        expect(describeAnswer(textAsk, only({ text: '   ' }))).toBe('（空）');
        expect(describeAnswer(textAsk, { answers: [{ id: 'q1' }] })).toBe('（空）');
        expect(describeAnswer(textAsk, only({ text: ' 就它了 ' }))).toBe('就它了');
    });

    it('bash 非零退出：抛错，但诊断（退出码 + stderr）在 error 里给全', async () => {
        // 内核口径（##353）：非零退出是**工具失败**，抛而不是 return —— 返回字符串会被 SDK
        // 当成正常结果画 ✓（"✓ + Command failed" 那种自相矛盾）。模型侧照样看得到诊断。
        const tools = buildChatTools({ cwd: dir, shell: true, bashTimeoutMs: 10_000 });
        await expect(toolOf(tools, 'bash').execute({ command: 'echo boom >&2; exit 3', cwd: dir })).rejects.toThrow(
            /exit_code: 3[\s\S]*boom/,
        );
    });

    it('journal：写一条走回调（不落文件、不进 cwd）', async () => {
        const seen: Array<{ kind: string; text: string }> = [];
        const tools = buildWorkTools({
            // 日志种类枚举由宿主注入（JOURNAL_KINDS 的真源仍在 entity-runtime/db.ts）
            onJournal: (input) => {
                seen.push(input);
            },
            journalKinds: JOURNAL_KINDS,
        });
        await toolOf(tools, 'journal').execute({ kind: 'decision', text: '选了 A' });
        expect(seen).toEqual([{ kind: 'decision', text: '选了 A' }]);
    });
});
