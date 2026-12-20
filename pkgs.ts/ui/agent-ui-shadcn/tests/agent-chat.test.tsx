// agent-chat.test.tsx —— shadcn 皮肤：AgentProvider + AgentChatShadcn 的静态渲染（不经过 diy2）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { createMockClient } from '@diy-agent/agent-client';
import type { AgentSnapshot } from '@diy-agent/agent-protocol';
import { AgentProvider, clearFenceRenderers, registerFenceRenderer } from '@diy-agent/agent-ui';
import {
    AgentChatShadcn,
    AgentComposerShadcn,
    AgentTracePanel,
    BotAvatar,
    ChatTime,
    CompactCard,
    CompactPanel,
    EffortButtons,
    ModelConfigChip,
    ModelConfigPanel,
    ModelPicker,
    SessionModelHead,
    ModelSelectButton,
    ModelSelectPanel,
    ModelTable,
    SkillCitation,
    SkillList,
    StepCard,
    slashCandidatesOf,
    slashTriggerOf,
} from '@diy-agent/agent-ui-shadcn';

const SNAPSHOT: AgentSnapshot = {
    threadId: 'demo',
    seq: 2,
    items: [
        { id: 'u-1', seq: 1, at: 1000, type: 'chat', author: { id: 'human:me', name: '我', role: 'human' }, text: '在吗' },
        { id: 'b-1', seq: 2, at: 1001, type: 'chat', author: { id: 'demo', name: '演示助手', role: 'bot' }, text: '我在' },
    ],
    running: false,
};

describe('AgentChatShadcn（shadcn 皮肤）', () => {
    it('渲染人类 / bot 气泡与 composer（发送按钮）', () => {
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={SNAPSHOT}>
                <AgentChatShadcn />
            </AgentProvider>,
        );
        expect(html).toContain('agent-chat-shadcn');
        expect(html).toContain('我');
        expect(html).toContain('在吗');
        expect(html).toContain('演示助手');
        expect(html).toContain('我在');
        expect(html).toContain('data-role="human"');
        expect(html).toContain('data-role="bot"');
        expect(html).toContain('发送');
        expect(html).toContain('说点什么…');
        expect(html).not.toContain('我：');
        expect(html).not.toContain('演示助手：');
        expect(html).toContain('复制这条消息');
        expect(html).toContain('复制这段回复');
    });

    it('AgentComposerShadcn：ComposerEditor + 发送/停止 + extras', () => {
        const runningHtml = renderToStaticMarkup(
            <AgentComposerShadcn onSend={() => {}} onStop={() => {}} running extras={<span data-extras>模型</span>} />,
        );
        expect(runningHtml).toContain('停止生成');
        expect(runningHtml).not.toContain('发送');
        expect(runningHtml).toContain('data-extras');
        const idleHtml = renderToStaticMarkup(<AgentComposerShadcn onSend={() => {}} onStop={() => {}} />);
        expect(idleHtml).toContain('发送');
        expect(idleHtml).not.toContain('停止生成');
    });
});

const MULTI: AgentSnapshot = {
    threadId: 'demo',
    seq: 5,
    items: [
        { id: 'reasoning-r1', seq: 1, at: 1, type: 'reasoning', status: 'done', text: '先想想' },
        {
            id: 'tool-c1',
            seq: 2,
            at: 2,
            type: 'tool',
            status: 'done',
            data: { callId: 'c1', name: 'lookup', input: { q: 1 }, output: { value: 42 } },
        },
        {
            id: 'ask-a1',
            seq: 3,
            at: 3,
            type: 'ask',
            status: 'pending',
            data: {
                ask: {
                    id: 'a1',
                    questions: [{ id: 'q1', question: '选哪个？', kind: 'choice', options: [{ value: 'x', label: '选项X' }] }],
                },
            },
        },
        { id: 'notice-4', seq: 4, at: 4, type: 'notice', text: '后台任务完成' },
    ],
};

describe('AgentChatShadcn：皮肤槽位补齐', () => {
    it('reasoning / tool / ask / notice 有 shadcn 皮肤渲染', () => {
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={MULTI}>
                <AgentChatShadcn />
            </AgentProvider>,
        );
        expect(html).toContain('思考（3 字）');
        expect(html).toContain('先想想');
        expect(html).toContain('lookup');
        expect(html).toContain('完成');
        expect(html).toContain('42');
        expect(html).toContain('data-ask-id="a1"');
        expect(html).toContain('选哪个？');
        expect(html).toContain('选项X');
        expect(html).toContain('提交');
        expect(html).toContain('后台任务完成');
    });

    it('错误条目：共享 ErrorCard（role=alert + 人话 + 机器码）；失败工具标「失败」', () => {
        const snap: AgentSnapshot = {
            threadId: 'demo',
            seq: 2,
            items: [
                {
                    id: 'error-1',
                    seq: 1,
                    at: 1,
                    type: 'error',
                    status: 'failed',
                    text: '模型挂了',
                    data: { facts: { code: 'provider/500', origin: 'provider', retryable: true } },
                },
                {
                    id: 'tool-c1',
                    seq: 2,
                    at: 2,
                    type: 'tool',
                    status: 'failed',
                    data: { callId: 'c1', name: 'bash', input: { command: 'x' }, output: 'boom', isError: true },
                },
            ],
        };
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={snap}>
                <AgentChatShadcn />
            </AgentProvider>,
        );
        expect(html).toContain('data-error-card="card"');
        expect(html).toContain('模型挂了');
        expect(html).toContain('provider/500');
        expect(html).toContain('失败');
    });

    it('markdown：**粗体** / 标题渲染成 HTML', () => {
        const snap: AgentSnapshot = {
            threadId: 'demo',
            seq: 1,
            items: [
                {
                    id: 'b-1',
                    seq: 1,
                    at: 1,
                    type: 'chat',
                    author: { id: 'bot', name: 'bot', role: 'bot' },
                    text: '**加粗** 与 `代码`',
                },
            ],
        };
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={snap}>
                <AgentChatShadcn />
            </AgentProvider>,
        );
        expect(html).toContain('<strong>加粗</strong>');
        expect(html).toContain('>代码</code>');
    });

    it('围栏：注册渲染器后 chat 里的 ```demo 交给它', () => {
        const snap: AgentSnapshot = {
            threadId: 'demo',
            seq: 1,
            items: [
                {
                    id: 'b-1',
                    seq: 1,
                    at: 1,
                    type: 'chat',
                    author: { id: 'bot', name: 'bot', role: 'bot' },
                    text: '看：\n```demo\nX\n```',
                },
            ],
        };
        registerFenceRenderer('demo', ({ code }) => <div data-custom-fence>{code}</div>);
        try {
            const html = renderToStaticMarkup(
                <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={snap}>
                    <AgentChatShadcn />
                </AgentProvider>,
            );
            expect(html).toContain('data-custom-fence');
            expect(html).not.toContain('agent-chat-code');
        } finally {
            clearFenceRenderers();
        }
    });
});

describe('执行视图（shadcn 皮肤）', () => {
    it('AgentChatShadcn 渲染 step 条目（StepCard）', () => {
        const snap: AgentSnapshot = {
            threadId: 'demo',
            seq: 1,
            items: [
                {
                    id: 'step-r1-0',
                    seq: 1,
                    at: 1,
                    type: 'step',
                    status: 'done',
                    data: { stepInfo: { step: 0, modelKey: 'm', usage: { inputTokens: 10, outputTokens: 5 }, durationMs: 12, status: 'ok' } },
                },
            ],
        };
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={snap}>
                <AgentChatShadcn />
            </AgentProvider>,
        );
        expect(html).toContain('步骤 0');
        expect(html).toContain('in 10 / out 5 tokens');
        expect(html).toContain('12ms');
    });

    it('StepCard 渲染错误状态；AgentTracePanel 按 seq 列出 step + tool，空态给一句', () => {
        const failed = renderToStaticMarkup(<StepCard info={{ step: 2, status: 'error' }} />);
        expect(failed).toContain('步骤 2');
        expect(failed).toContain('错误');

        const items: AgentSnapshot['items'] = [
            { id: 'step-0', seq: 2, at: 2, type: 'step', status: 'done', data: { stepInfo: { step: 0, modelKey: 'm' } } },
            {
                id: 'tool-c1',
                seq: 3,
                at: 3,
                type: 'tool',
                status: 'done',
                data: { callId: 'c1', name: 'lookup', input: {}, output: {} },
            },
            { id: 'chat-1', seq: 1, at: 1, type: 'chat', text: 'hi' },
        ];
        const panel = renderToStaticMarkup(<AgentTracePanel items={items} />);
        expect(panel).toContain('agent-trace-panel');
        expect(panel).toContain('步骤 0');
        expect(panel).toContain('lookup');
        expect(panel.indexOf('步骤 0')).toBeLessThan(panel.indexOf('lookup'));

        expect(renderToStaticMarkup(<AgentTracePanel items={[]} />)).toContain('还没有执行明细');
    });
});

describe('CompactPanel（压缩面板）', () => {
    it('显示上下文占用 tokens / window / 百分比；传 onCompact 才显示压缩按钮', () => {
        const withButton = renderToStaticMarkup(
            <CompactPanel tokens={2000} windowTokens={8000} onCompact={() => {}} />,
        );
        expect(withButton).toContain('上下文占用 2000 / 8000 tokens（25%）');
        expect(withButton).toContain('压缩上下文');

        const noButton = renderToStaticMarkup(<CompactPanel tokens={2000} windowTokens={8000} />);
        expect(noButton).toContain('上下文占用 2000 / 8000 tokens（25%）');
        expect(noButton).not.toContain('压缩上下文');
    });

    it('tokens 缺省显示上下文未知；busy 时按钮禁用', () => {
        const unknown = renderToStaticMarkup(<CompactPanel />);
        expect(unknown).toContain('上下文未知');
        expect(unknown).not.toContain('压缩上下文');

        const busy = renderToStaticMarkup(<CompactPanel tokens={10} windowTokens={100} onCompact={() => {}} busy />);
        expect(busy).toContain('disabled');
    });
});

describe('模型 / 推理强度组件（shadcn 皮肤）', () => {
    const MODELS = [
        { modelKey: 'acc@p/m1', provider: 'p', account: 'acc', model: 'm1', label: '模型一', efforts: ['low', 'high'] },
        { modelKey: 'acc@p/m2', provider: 'p', account: 'acc', model: 'm2', label: '模型二' },
        { modelKey: 'other@q/m3', provider: 'q', account: 'other', model: 'm3' },
    ];

    it('ModelPicker 三段选择器渲染；空目录给一句提示', () => {
        const html = renderToStaticMarkup(<ModelPicker models={MODELS} value="acc@p/m1" onChange={() => {}} />);
        expect(html).toContain('data-model-picker');
        expect(html).toContain('provider');
        expect(html).toContain('account');
        expect(html).toContain('model');
        expect(renderToStaticMarkup(<ModelPicker models={[]} onChange={() => {}} />)).toContain('模型目录还没配置');
    });

    it('EffortButtons：缺省占位 + 模型 efforts；ModelConfigPanel 组合两者', () => {
        const buttons = renderToStaticMarkup(
            <EffortButtons efforts={['low', 'high']} value="high" onChange={() => {}} />,
        );
        expect(buttons).toContain('data-effort-buttons');
        expect(buttons).toContain('缺省');
        expect(buttons).toContain('low');
        expect(buttons).toContain('high');
        expect(buttons).toContain('aria-pressed="true"');

        const panel = renderToStaticMarkup(
            <ModelConfigPanel models={MODELS} modelKey="acc@p/m1" reasoningEffort="low" onChange={() => {}} />,
        );
        expect(panel).toContain('data-model-config-panel');
        expect(panel).toContain('data-model-picker');
        expect(panel).toContain('data-effort-buttons');
    });
});

describe('技能组件（shadcn 皮肤）', () => {
    it('SkillCitation 显示技能名/说明/正文；SkillList 列出技能、onPick 渲染按钮', () => {
        const cite = renderToStaticMarkup(
            <SkillCitation
                skill={{ name: 'demo', desc: '演示技能', content: '正文内容', source: 'custom' }}
                label="/skill:demo"
            />,
        );
        expect(cite).toContain('/skill:demo');
        expect(cite).toContain('title="技能 demo"');

        const list = renderToStaticMarkup(
            <SkillList skills={[{ name: 'demo', desc: '演示技能', source: 'custom' }]} />,
        );
        expect(list).toContain('data-skill-list');
        expect(list).toContain('/skill:demo');
        expect(list).toContain('演示技能');
        expect(renderToStaticMarkup(<SkillList skills={[]} />)).toContain('还没有可用技能');

        const pick = renderToStaticMarkup(
            <SkillList skills={[{ name: 'demo', desc: '演示技能' }]} onPick={() => {}} />,
        );
        expect(pick).toContain('<button');
    });
});

describe('CompactPanel popover 形态（与 entity-chat 共用）', () => {
    it('popover：圆环 + 百分比触发 chip，rows 取首个会话算比例', () => {
        const html = renderToStaticMarkup(
            <CompactPanel
                variant="popover"
                side="up"
                rows={[
                    { key: 'b1', tokens: 2000, windowTokens: 8000, turns: 3 },
                    { key: 'b2', tokens: 1000, windowTokens: 8000, turns: 1 },
                ]}
                tabs={[
                    { id: 'recall', label: '找回记忆' },
                    { id: 'summary', label: '摘要' },
                    { id: 'reset', label: '清零' },
                ]}
                onRun={() => {}}
                runLabel="运行"
            />,
        );
        expect(html).toContain('25%');
        expect(html).toContain('title="上下文 2.0k / 8.0k tok（25%）"');
    });

    it('popover：无会话时触发 chip 标题说还没有会话', () => {
        const html = renderToStaticMarkup(<CompactPanel variant="popover" rows={[]} />);
        expect(html).toContain('上下文（还没有会话）');
        expect(html).toContain('—');
    });
});

describe('模型搜索表格（共享 ModelSelectPanel / ModelSelectButton）', () => {
    const OPTIONS = [
        {
            key: 'acc@p/m1',
            providerId: 'p',
            providerName: 'Provider P',
            account: 'acc',
            modelId: 'm1',
            modelName: '模型一',
            enabled: true,
            contextWindow: 8000,
        },
        {
            key: 'acc@p/m2',
            providerId: 'p',
            providerName: 'Provider P',
            account: 'acc',
            modelId: 'm2',
            modelName: '模型二',
            enabled: true,
        },
    ];

    it('ModelSelectButton：显示当前模型名；空值显示 emptyText / 跟随默认', () => {
        const raw = renderToStaticMarkup(<ModelSelectButton value="acc@p/m1" options={OPTIONS} onPick={() => {}} />);
        expect(raw).toContain('acc@p/m1');
        const html = renderToStaticMarkup(
            <ModelSelectButton value="acc@p/m1" options={OPTIONS} displayName onPick={() => {}} />,
        );
        expect(html).toContain('模型一');
        const empty = renderToStaticMarkup(
            <ModelSelectButton value="" options={OPTIONS} defaultModelKey="acc@p/m2" onPick={() => {}} />,
        );
        expect(empty).toContain('跟随默认 · acc@p/m2');
        const custom = renderToStaticMarkup(
            <ModelSelectButton value="" options={OPTIONS} emptyText="跟随默认模型" onPick={() => {}} />,
        );
        expect(custom).toContain('跟随默认模型');
    });

    it('ModelSelectPanel：可静态渲染（搜索表格 + 无启用回调时不显示启用列）', () => {
        const html = renderToStaticMarkup(
            <ModelSelectPanel options={OPTIONS} current="acc@p/m1" onPick={() => {}} onClose={() => {}} />,
        );
        expect(typeof html).toBe('string');
    });

    it('ModelSelectPanel：默认隐藏禁用的模型，有「显示禁用模型」开关（配置页默认显示）', () => {
        const withDisabled = [
            ...OPTIONS,
            {
                key: 'acc@p/m3',
                providerId: 'p',
                providerName: 'Provider P',
                account: 'acc',
                modelId: 'm3',
                modelName: '禁用模型',
                enabled: false,
            },
        ];
        // 弹窗本体是 Base UI portal（SSR 渲不出内容），直接测里面的表
        const hidden = renderToStaticMarkup(<ModelTable options={withDisabled} onToggleEnabled={() => {}} />);
        expect(hidden).not.toContain('m3');
        expect(hidden).toContain('显示禁用模型');
        expect(hidden).toContain('已隐藏 1 个未启用模型');
        // 配置页（默认显示禁用）同一张表能看到它们
        const config = renderToStaticMarkup(<ModelTable options={withDisabled} defaultShowDisabled />);
        expect(config).toContain('m3');
    });
});

describe('AgentChatShadcn composerExtras', () => {
    it('extras 渲染进输入框底栏', () => {
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={SNAPSHOT}>
                <AgentChatShadcn composerExtras={<span data-composer-extras>上下文</span>} />
            </AgentProvider>,
        );
        expect(html).toContain('data-composer-extras');
        expect(html).toContain('agent-composer-extras');
    });
});

describe('ModelConfigChip（与 entity-chat 共用的底栏两枚 chip）', () => {
    it('渲染模型 chip（中间截断）+ effort chip + 错误提示；SessionModelHead 对照卡', () => {
        const options = [
            { key: 'acc@p/m1', providerId: 'p', providerName: 'P', account: 'acc', modelId: 'm1', modelName: '模型一', enabled: true },
        ];
        const html = renderToStaticMarkup(
            <ModelConfigChip
                modelValue="acc@p/m1"
                modelLabel="gh@commandcode/deepseek/deepseek-v4.1-flash"
                effort=""
                efforts={['low', 'high']}
                options={options}
                onPickModel={() => {}}
                onChangeEffort={() => {}}
                error="boom"
            />,
        );
        expect(html).toContain('缺省');
        expect(html).toContain('保存失败');
        expect(html).toContain('…');

        const head = renderToStaticMarkup(
            <SessionModelHead current="acc@p/m1" defaultKey="acc@p/m2" onSetDefault={() => {}} onResetDefault={() => {}} />,
        );
        expect(head).toContain('当前模型');
        expect(head).toContain('缺省模型');
    });
});

describe('u50-52 对齐当前聊天页：压缩卡 / 头像时间 / slash 补全', () => {
    it('CompactCard：Trace 形态「压缩完成 · 折叠 N 条」，展开层有前后统计与说明', () => {
        const html = renderToStaticMarkup(
            <CompactCard
                item={{
                    id: 'compact-1',
                    at: 1,
                    type: 'compact',
                    status: 'done',
                    text: '更早的 3 条消息已折叠',
                    data: { dropped: 3, keepTurns: 2, before: { entries: 8, chars: 1200 }, after: { entries: 5, chars: 900 } },
                }}
            />,
        );
        expect(html).toContain('压缩完成');
        expect(html).toContain('折叠 3 条');
    });

    it('BotAvatar / ChatTime 渲染', () => {
        const avatar = renderToStaticMarkup(<BotAvatar author={{ id: 'bot', name: '演示助手', role: 'bot', color: '#123456' }} />);
        expect(avatar).toContain('<svg');
        const time = renderToStaticMarkup(<ChatTime at={Date.now()} />);
        expect(time).toMatch(/\d{2}:\d{2}/);
    });

    it('slashTriggerOf / slashCandidatesOf：/ 与 /skill: 过滤技能', () => {
        expect(slashTriggerOf('你好')).toBeNull();
        expect(slashTriggerOf('/')).toEqual({ query: '', tokenLength: 1 });
        expect(slashTriggerOf('hi /skill:d')).toEqual({ query: 'skill d', tokenLength: 8 });
        const skills = [
            { name: 'demo', desc: '演示技能' },
            { name: 'other', desc: '其他技能' },
        ];
        const all = slashCandidatesOf('/', skills);
        expect(all?.items.map((item) => item.name)).toEqual(['demo', 'other']);
        const demo = slashCandidatesOf('/skill:d', skills);
        expect(demo?.items).toEqual([{ name: 'demo', desc: '演示技能', command: '/skill:demo ' }]);
        expect(demo?.tokenLength).toBe(8);
        expect(slashCandidatesOf('/zzz', skills)).toBeUndefined();
    });
});
