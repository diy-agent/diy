// a2uiMarkdown.test.tsx —— `a2ui` 围栏代码块要变成 UI，坏 JSON 退回普通代码块（#108 · 协议 1.0）
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const room = { id: 'task-1', type: 'task', name: '任务' };

vi.mock('../src/store', async () => {
    const actual = await vi.importActual<Record<string, unknown>>('../src/store');
    return { ...actual, useSelectedChat: () => room };
});

const { Markdown } = await import('../src/components/Markdown');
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
