// a2uiMarkdown.test.tsx —— `a2ui` 围栏代码块要变成 UI，坏 JSON 退回普通代码块（#108 · 协议 1.0）
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const room = { id: 'task-1', type: 'task', name: '任务' };

vi.mock('../src/store', async () => {
    const actual = await vi.importActual<Record<string, unknown>>('../src/store');
    return { ...actual, useSelectedChat: () => room };
});

const { Markdown } = await import('../src/components/Markdown');
const { A2uiStyleProvider } = await import('../src/a2uiStyle');
const { RichA2uiView } = await import('../src/components/A2uiRichView');
const { parseA2uiMessages } = await import('../src/components/A2uiBlock');
const { compileA2uiExpress } = await import('../src/components/a2uiExpress');

const render = (text: string): string => renderToStaticMarkup(<Markdown text={text} />);

const VALID = JSON.stringify([
    {
        version: '1.0',
        createSurface: {
            surfaceId: 's1',
            catalogId: 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
        },
    },
    {
        version: '1.0',
        updateComponents: {
            surfaceId: 's1',
            components: [
                { id: 'root', component: 'Column', children: ['t1'] },
                { id: 't1', component: 'Text', weight: 700, text: { '@path': '/title' } },
            ],
        },
    },
    {
        version: '1.0',
        updateDataModel: { surfaceId: 's1', path: '/', value: { title: '你好' } },
    },
]);

describe('parseA2uiMessages（A2UI 1.0）', () => {
    it('接受 1.0 消息数组与单条消息', () => {
        expect(parseA2uiMessages(VALID)).toHaveLength(3);
        expect(parseA2uiMessages(JSON.stringify(JSON.parse(VALID)[0]))).toHaveLength(1);
    });

    it('拒绝坏 JSON / 缺信封 / 不是 1.0 的消息', () => {
        expect(parseA2uiMessages('[{"version":"1.0"')).toBeUndefined();
        expect(parseA2uiMessages('{"foo":1}')).toBeUndefined();
        expect(parseA2uiMessages('[{"version":"v0.9","createSurface":{}}]')).toBeUndefined();
        expect(parseA2uiMessages('[]')).toBeUndefined();
    });
});

describe('Markdown 里的 a2ui 围栏', () => {
    it('合法 A2UI 消息：画成 A2uiBlock 容器，不再是代码块', () => {
        const html = render('前面说完\n\n```a2ui\n' + VALID + '\n```');
        expect(html).toContain('data-slot="a2ui-block"');
        expect(html).not.toContain('data-slot="code-block"');
    });

    it('不完整 / 坏的 a2ui 围栏：退回普通代码块（流式途中不闪空框）', () => {
        const html = render('```a2ui\n[{"version":"1.0","createSurface":\n```');
        expect(html).not.toContain('data-slot="a2ui-block"');
        expect(html).toContain('data-slot="code-block"');
        expect(html).toContain('>a2ui<');
    });
});

const EXPRESS = [
    'root = Column([title, btn])',
    'title = Text($/title)',
    'btn = Button(btnText, "primary", Event("ping"))',
    'btnText = Text("点我")',
    '$/title = "Express 你好"',
].join('\n');

describe('A2UI Express 围栏（a2ui-express）', () => {
    it('compileA2uiExpress 把 Express 编译成 1.0 消息（含绑定与 action）', () => {
        const result = compileA2uiExpress(EXPRESS, 'exp_test');
        if ('error' in result) throw new Error(result.error);
        expect(result.messages.length).toBeGreaterThanOrEqual(1);
        const json = JSON.stringify(result.messages);
        expect(json).toContain('"version":"1.0"');
        expect(json).toContain('"@path":"/title"');
        expect(json).toContain('"name":"ping"');
        expect(json).toContain('"component":"Column"');
    });

    it('坏了就报错（不静默产空 UI）', () => {
        const result = compileA2uiExpress('root = Nope(', 'exp_bad');
        expect('error' in result).toBe(true);
    });

    it('Markdown 里 ```a2ui-express 画成 A2uiBlock 容器', () => {
        const html = render('```a2ui-express\n' + EXPRESS + '\n```');
        expect(html).toContain('data-slot="a2ui-block"');
        expect(html).not.toContain('data-slot="code-block"');
    });

    it('Express 编译失败：显示错误 + 原代码块', () => {
        const html = render('```a2ui-express\nroot = Nope(\n```');
        expect(html).toContain('A2UI Express 编译失败');
        expect(html).toContain('data-slot="code-block"');
    });
});

const RICH_MESSAGES = [
    {
        version: '1.0',
        createSurface: {
            surfaceId: 'rich1',
            catalogId: 'https://copilotkit.ai/a2ui/catalogs/playground/v1',
            components: [
                { id: 'root', component: 'Column', children: ['head', 'callout', 'table', 'quote'], gap: 3 },
                {
                    id: 'head',
                    component: 'Heading',
                    text: 'Alphabet (GOOGL) News Search',
                    eyebrow: 'Financial Intelligence',
                    subtitle: "Showing results for 'ai芯片态势'",
                },
                { id: 'callout', component: 'Callout', title: 'TPU 动量', text: '推理成本下降 67%', icon: 'cpu' },
                {
                    id: 'table',
                    component: 'DataTable',
                    title: 'Top Articles',
                    columns: [
                        { key: 'title', label: 'Headline' },
                        { key: 'source', label: 'Source' },
                    ],
                    rows: [{ title: 'Trillium TPU v6e', source: 'Reuters' }],
                    searchable: true,
                },
                {
                    id: 'quote',
                    component: 'Quote',
                    text: 'dual strategy gives it a margin buffer',
                    author: 'Stacy Rasgon',
                    role: 'Bernstein',
                },
            ],
            dataModel: { query: 'ai芯片态势' },
        },
    },
];

describe('富组件渲染器（RichA2uiView · 对比实验）', () => {
    it('能画 CopilotKit playground 风格的富组件（Heading / Callout / DataTable / Quote）', () => {
        const html = renderToStaticMarkup(<RichA2uiView messages={RICH_MESSAGES} />);
        expect(html).toContain('data-style="rich"');
        expect(html).toContain('Financial Intelligence');
        expect(html).toContain('Alphabet (GOOGL) News Search');
        expect(html).toContain('推理成本下降 67%');
        expect(html).toContain('Trillium TPU v6e');
        expect(html).toContain('Stacy Rasgon');
    });

    it('富组件表面下，```a2ui 围栏走富渲染器（data-style=rich）', () => {
        const html = renderToStaticMarkup(
            <A2uiStyleProvider value="rich">
                <Markdown text={'```a2ui\n' + VALID + '\n```'} />
            </A2uiStyleProvider>,
        );
        expect(html).toContain('data-style="rich"');
        expect(html).not.toContain('data-slot="code-block"');
    });
});

describe('mermaid 围栏（图形走 Markdown 层）', () => {
    it('```mermaid 渲染为 MermaidBlock 容器，不再是代码块', () => {
        const html = render('```mermaid\nflowchart LR\n  A --> B\n```');
        expect(html).toContain('data-slot="mermaid-block"');
        expect(html).not.toContain('data-slot="code-block"');
    });
});

describe('图表富组件（Chart / Sparkline / Heatmap）', () => {
    it('默认表面遇到 Chart 也自动走富组件渲染器', () => {
        const chart = JSON.stringify([
            {
                version: '1.0',
                createSurface: {
                    surfaceId: 'c1',
                    catalogId: 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
                    components: [
                        { id: 'root', component: 'Column', children: ['rev'] },
                        {
                            id: 'rev',
                            component: 'Chart',
                            chartType: 'bar',
                            title: '季度营收',
                            xKey: 'q',
                            data: [{ q: 'Q1', rev: 120 }],
                        },
                    ],
                },
            },
        ]);
        const html = render('```a2ui\n' + chart + '\n```');
        expect(html).toContain('data-style="rich"');
        expect(html).toContain('chart-placeholder');
        expect(html).toContain('季度营收');
    });
});
