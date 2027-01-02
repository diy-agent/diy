// context-contract.test.ts —— 上下文各节「zod 声明 / help 文案 / provider 实际值」三方一致（Work #326 u1）。
//
// 用户报的 bug：system 里 identity 节的 help 写着「identity.md 渲染结果」—— 而仓库里没有这个模版，
// 值是 identityProvider 现拼的。顺手把 19 个节全过一遍，并补上「多给字段不再静默丢」的运行时校验。
//
// 这里守三类不变量：
//   ① 契约对齐：provider 的 key 集合 == zod 契约顶层键集合；provider 的值能通过严格装配（无未声明字段）
//   ② help 说真话：resolveHelps 的结果 == zod 派生文档（context 的机制 help 是唯一例外）；
//      文案不假托不存在的模版文件
//   ③ 静默丢字段回归：works 的 steps 摘要行必须真进 vars
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
    assembleFromProviders,
    createMountLayer,
    describeSchema,
    helpsOf,
    type SchemaDoc,
} from '@diy-agent/context';
import { AssembleGlobalsSchema } from '../src/globals-schema';
import { chatProviders, createChatContext, type ChatContextOptions } from '../src/system-context';
import { clearWatchCache } from '../src/watch-cache';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'entity-contract-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    clearWatchCache();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 全量 options：让 19 个节全都出值（漏一节「契约有没有声明」就查不出来） */
function fullOptions(): ChatContextOptions {
    const root = tmp();
    const repo = join(root, 'repo');
    mkdirSync(join(repo, 'docs'), { recursive: true });
    writeFileSync(join(repo, 'AGENTS.md'), '# 规则\n');
    writeFileSync(join(repo, 'docs', 'a.md'), '---\ndesc: 文档 A\n---\n\n正文\n');
    const mounts = createMountLayer();
    mounts.register('skill', {
        desc: '技能',
        entries: () => [{ key: 'demo', desc: '演示', read: () => '技能全文' }],
    });
    mounts.mount('skill:demo');
    return {
        spec: {
            id: 'task:t-contract',
            type: 'task',
            data: {
                title: '契约检查',
                status: 'open',
                parent: '',
                created: '2026-12-31',
                updated: '2026-12-31',
                changeType: 'fix',
                module: 'agent',
                priority: 'P1',
                persona: '',
                dir: repo,
                taskDir: join(root, 'task'),
            },
        },
        cwd: repo,
        cwdInfo: () => ({ path: repo }),
        home: join(root, 'home'),
        skillsRoot: join(root, 'skills'),
        dirs: { project: repo, home: join(root, 'task') },
        identity: () => ({ name: '小满', persona: '产品视角。' }),
        members: () => [{ id: 'bot-1', name: 'bot', key: 'bot', main: true }],
        journal: () => [{ at: 1_700_000_000_000, kind: 'decision', text: '决定 X', writer: 'bot' } as never],
        journalWriter: (writer) => writer ?? '他人写',
        apiHelp: () => [{ path: 'chat.send', desc: '发消息', mode: 'unary', groupDesc: '房间对话' } as never],
        toolsHint: () => ({ general: '回答简洁' }),
        systemNote: () => 'A2UI 模式提示',
        self: () => ({
            window: { ratio: 10 },
            last: { cacheHit: 50 },
            turn: { cost: 0.2, unpriced: 1 },
        }),
        works: () => ({
            works: [
                {
                    id: 'w-1',
                    number: 7,
                    title: '测试 Work',
                    status: 'open',
                    approvalMode: 'auto',
                    workDir: join(root, 'workdir'),
                    brief: '工作定义摘要',
                    files: ['brief.md', 'notes/ (1)'],
                    workItems: [
                        { id: 'u1', number: 1, seq: 0, workitem: '条目一', status: 'open', priority: 'P1' },
                    ],
                    steps: [
                        {
                            workId: 'w-1',
                            id: 's1',
                            title: '步骤一',
                            type: 'do',
                            status: 'open',
                            after: [],
                            dueAt: null,
                            rev: 1,
                            data: {},
                            createdAt: 1,
                            updatedAt: 1,
                        },
                    ],
                },
            ],
        }),
        mounts,
    };
}

function varsDocOf(system: string): Record<string, unknown> {
    const sys = JSON.parse(system) as Record<string, { vars?: unknown; help?: unknown } | null>;
    const out: Record<string, unknown> = {};
    for (const [unit, node] of Object.entries(sys)) {
        if (node !== null && typeof node === 'object' && 'vars' in node) out[unit] = node.vars;
    }
    return out;
}

function helpDocOf(system: string): Record<string, SchemaDoc> {
    const sys = JSON.parse(system) as Record<string, { help?: SchemaDoc } | null>;
    const out: Record<string, SchemaDoc> = {};
    for (const [unit, node] of Object.entries(sys)) {
        if (node?.help !== undefined) out[unit] = node.help;
    }
    return out;
}

describe('上下文契约：provider / zod / help 三方对齐（Work #326 u1）', () => {
    it('provider 的 key 集合 == zod 契约顶层键（没有死声明、没有漏声明）', () => {
        const opts = fullOptions();
        const providerKeys = chatProviders(opts).map((provider) => provider.key);
        const declaredKeys = Object.keys(AssembleGlobalsSchema.shape);
        expect([...providerKeys].sort()).toEqual([...declaredKeys].sort());
    });

    it('全量场景下每个 provider 的值都通过严格装配（含「多给字段就报错」）', () => {
        const providers = chatProviders(fullOptions());
        expect(() => assembleFromProviders(providers, AssembleGlobalsSchema)).not.toThrow();
    });

    it('taskExtensions 塞了契约未声明的字段 → 装配时抛错（不静默丢）', () => {
        const opts = fullOptions();
        const ctx = createChatContext({ ...opts, taskExtensions: () => ({ children: ['task:t-c1'] }) });
        expect(() => ctx.open()).toThrow(/task\.children/);
    });

    it('helpsOf 的结果与 zod 派生文档一致（context 的机制 help 是唯一例外）', () => {
        const providers = chatProviders(fullOptions());
        const declared = helpsOf(providers);
        const zodDoc = describeSchema(AssembleGlobalsSchema) as Record<string, SchemaDoc>;
        for (const provider of providers) {
            if (provider.key === 'context') {
                // 机制 help：信封形状 + updates 写法（zod 描述不了的总逻辑），不是从字段 zod 派生
                expect(declared[provider.key]).toMatchObject({
                    about: expect.any(String),
                    updates: expect.anything(),
                });
                continue;
            }
            expect(declared[provider.key] ?? zodDoc[provider.key]).toEqual(zodDoc[provider.key]);
        }
    });

    it('help 文案说真话：identity / guard 不再假托模版文件，conventions 用 zod 描述', () => {
        const system = createChatContext(fullOptions()).open().system;
        const helps = helpDocOf(system);
        expect(helps.identity?.desc).not.toContain('identity.md');
        expect(helps.identity?.desc).toContain('身份句');
        expect(helps.guard?.desc).not.toContain('_guard.md');
        expect(helps.guard?.desc).toContain('GUARD_SECTION');
        expect(helps.conventions?.desc).toBe(
            '输出约定（产品级）：给地址 / 代码反引号 / 引用写法等；与用户风格冲突时以它为准',
        );
    });

    it('死声明已删：rules / facts / reqlog / persona / project / task.work / chat.recent / cwd.isAppDir', () => {
        const doc = describeSchema(AssembleGlobalsSchema) as Record<string, SchemaDoc>;
        for (const gone of ['rules', 'facts', 'reqlog', 'persona', 'project']) {
            expect(doc).not.toHaveProperty(gone);
        }
        const task = doc.task as SchemaDoc;
        for (const gone of ['work', 'attempt', 'reviewState']) expect(task).not.toHaveProperty(gone);
        expect(doc.chat).not.toHaveProperty('recent');
        expect(doc.cwd).not.toHaveProperty('isAppDir');
    });

    it('works 的动态步骤摘要行进 vars（不被 zod 静默 strip）', () => {
        const opts = fullOptions();
        const vars = varsDocOf(createChatContext(opts).open().system) as {
            works?: Record<string, { steps?: string[] }>;
        };
        expect(vars.works?.['7']?.steps).toEqual(['s1 (do/open): 步骤一']);
    });

    it('works 的工作目录字段进 vars（workDir / brief / files 不被 zod 静默 strip）', () => {
        const opts = fullOptions();
        const vars = varsDocOf(createChatContext(opts).open().system) as {
            works?: Record<string, { workDir?: string; brief?: string; files?: string[] }>;
        };
        expect(vars.works?.['7']).toMatchObject({
            workDir: expect.stringContaining('workdir'),
            brief: '工作定义摘要',
            files: ['brief.md', 'notes/ (1)'],
        });
    });

    it('契约里声明了 works.workDir / brief / files（help 能看见）', () => {
        const doc = describeSchema(AssembleGlobalsSchema) as Record<string, SchemaDoc>;
        const values = (doc.works as SchemaDoc)['values'] as SchemaDoc;
        expect(values).toHaveProperty('workDir');
        expect(values).toHaveProperty('brief');
        expect(values).toHaveProperty('files');
    });

    it('契约里声明了 works.steps（help 能看见）', () => {
        const doc = describeSchema(AssembleGlobalsSchema) as Record<string, SchemaDoc>;
        const values = (doc.works as SchemaDoc)['values'] as SchemaDoc;
        expect(values).toHaveProperty('steps');
    });
});
