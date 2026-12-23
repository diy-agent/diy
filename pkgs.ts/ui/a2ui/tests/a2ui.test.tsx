// a2ui.test.tsx —— A2UI 渲染包自测（解析 / 围栏组件 / 富组件 / 图表 / Mermaid 占位）
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ReactCatalogComponent } from '@a2ui/react';
import { MessageProcessor } from '@a2ui/web_core';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';

import { parseA2uiMessages } from '../src/A2uiBlock';
import { compileA2uiExpress } from '../src/a2uiExpress';
import { A2uiExpressFence, A2uiJsonFence, MermaidFence } from '../src/fences';
import { RichA2uiView } from '../src/A2uiRichView';

const render = (node: React.ReactNode): string => renderToStaticMarkup(<>{node}</>);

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
    it('接受 1.0 消息数组与单条消息，拒绝坏数据 / 旧版本', () => {
        expect(parseA2uiMessages(VALID)).toHaveLength(3);
        expect(parseA2uiMessages(JSON.stringify(JSON.parse(VALID)[0]))).toHaveLength(1);
        expect(parseA2uiMessages('[{"version":"1.0"')).toBeUndefined();
        expect(parseA2uiMessages('{"foo":1}')).toBeUndefined();
        expect(parseA2uiMessages('[{"version":"v0.9","createSurface":{}}]')).toBeUndefined();
    });

    it('JSON 字符串里带裸换行 / Tab、尾逗号（模型常见手滑）走官方 DirectJsonParser 也能解析并渲染', () => {
        // 真实现场：task 01a22fd2 的 Text.text 里直接断行 → 非法 JSON → 围栏退回原代码块。
        const raw =
            '[{"version":"1.0","createSurface":{"surfaceId":"s1","catalogId":"https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"}},' +
            '{"version":"1.0","updateComponents":{"surfaceId":"s1","components":[' +
            '{"id":"root","component":"Column","children":["t1"]},' +
            '{"id":"t1","component":"Text","text":"第一行\n第二行\tTab"}]}}]';
        expect(() => JSON.parse(raw)).toThrow();
        const messages = parseA2uiMessages(raw);
        expect(messages).toHaveLength(2);
        const comps = (messages![1] as any).updateComponents.components as Array<{ id: string; text?: string }>;
        expect(comps[1]!.text).toBe('第一行\n第二行\tTab');

        const html = render(<A2uiJsonFence code={raw} language="a2ui" fallback={<pre>FALLBACK</pre>} />);
        expect(html).toContain('data-slot="a2ui-block"');
        expect(html).not.toContain('FALLBACK');

        // 尾逗号也是模型常写错的；JSON.parse 不认，DirectJsonParser 认
        const trailing = VALID.replace(/\]$/, ',]');
        expect(() => JSON.parse(trailing)).toThrow();
        expect(parseA2uiMessages(trailing)).toHaveLength(3);
    });
});

describe('围栏组件（宿主注册表只认 FenceProps）', () => {
    it('A2uiJsonFence：合法 1.0 JSON 画成 A2uiBlock；坏 JSON 退回 fallback', () => {
        const ok = render(<A2uiJsonFence code={VALID} language="a2ui" fallback={<pre>FALLBACK</pre>} />);
        expect(ok).toContain('data-slot="a2ui-block"');
        const bad = render(
            <A2uiJsonFence code={'[{"version":"1.0",'} language="a2ui" fallback={<pre>FALLBACK</pre>} />,
        );
        expect(bad).toContain('FALLBACK');
    });

    it('A2uiExpressFence：编译 Express / 坏了显示错误 + fallback', () => {
        const expr = 'root = Column([t1])\nt1 = Text("你好")';
        const ok = render(<A2uiExpressFence code={expr} language="a2ui-express" fallback={<pre>FALLBACK</pre>} />);
        expect(ok).toContain('data-slot="a2ui-block"');
        const bad = render(
            <A2uiExpressFence code="root = Nope(" language="a2ui-express" fallback={<pre>FALLBACK</pre>} />,
        );
        expect(bad).toContain('A2UI Express 编译失败');
        expect(bad).toContain('FALLBACK');
    });

    it('MermaidFence：出 mermaid 占位块 + 顶部 bar（含源码切换键）', () => {
        const html = render(<MermaidFence code="flowchart LR\n A --> B" language="mermaid" />);
        expect(html).toContain('data-slot="mermaid-block"');
        expect(html).toContain('data-slot="mermaid-bar"');
        expect(html).toContain('data-slot="mermaid-view-toggle"');
        expect(html).toContain('查看源码');
    });

    it('compileA2uiExpress 单测：产出 1.0 消息含 @path 与 action', () => {
        const result = compileA2uiExpress(
            'root = Column([title, btn])\ntitle = Text($/title)\nbtn = Button(btnText, "primary", Event("ping"))\nbtnText = Text("点我")\n$/title = "hello"',
            'exp_test',
        );
        if ('error' in result) throw new Error(result.error);
        const json = JSON.stringify(result.messages);
        expect(json).toContain('"@path":"/title"');
        expect(json).toContain('"name":"ping"');
    });

    it('别名根（root = col）：补齐 createSurface、目标组件改名为 root，不再报 Surface not found', () => {
        const src =
            'root = col\ncol = Column([card])\ncard = Card(inner)\ninner = Column([t1, row])\nt1 = Text("你好")\nrow = Row([t2])\nt2 = Text("世界")';
        const result = compileA2uiExpress(src, 'exp_alias');
        if ('error' in result) throw new Error(result.error);
        const json = JSON.stringify(result.messages);
        expect(json).toContain('"createSurface"');
        expect(json).toContain('"id":"root"');
        expect(json).not.toContain('"id":"col"');
        const html = render(<A2uiExpressFence code={src} language="a2ui-express" fallback={<pre>FALLBACK</pre>} />);
        expect(html).toContain('data-slot="a2ui-block"');
        expect(html).not.toContain('A2UI Express 编译失败');
    });

    it('别名根原样本（任务 01a298ce）可编译', () => {
        const src = [
            'root = col',
            'col = Column([card])',
            'card = Card(inner)',
            'inner = Column([t1, t2, row])',
            't1 = Text("A2UI 输出示例", "body")',
            't2 = Text("a2ui-express：一行一个组件，宿主渲染成真组件", "caption")',
            'row = Row([b])',
            'b = Button(b1t, "primary", Event("ping"))',
            'b1t = Text("点我", "caption")',
        ].join('\n');
        const result = compileA2uiExpress(src, 'expr__r_3i7_');
        if ('error' in result) throw new Error(result.error);
        expect(result.messages.some((m) => 'createSurface' in (m as unknown as Record<string, unknown>))).toBe(true);
    });

    it('根本没有 root 组件（也没别名）时报清楚的错', () => {
        const result = compileA2uiExpress('t1 = Text("hi")', 'exp_noroot');
        if (!('error' in result)) throw new Error('应当编译失败');
        expect(result.error).toContain('root');
        expect(result.error).not.toContain('Surface not found');
    });
});

describe('compileA2uiExpress 组件 id 规范化', () => {
    const componentIds = (messages: unknown[]): string[] =>
        messages.flatMap((message) => {
            const record = message as Record<string, unknown>;
            for (const key of ['createSurface', 'updateComponents']) {
                const holder = record[key] as { components?: { id?: string }[] } | undefined;
                if (Array.isArray(holder?.components)) return holder.components.map((c) => c.id ?? '');
            }
            return [];
        });

    it('根固定 root，其余按出现顺序改成 c1、c2…，引用一并改', () => {
        const result = compileA2uiExpress(
            'root = Column([title, card])\ntitle = Text("标题")\ncard = Card(body)\nbody = Text("正文")',
            'exp_norm',
        );
        if ('error' in result) throw new Error(result.error);
        expect(componentIds(result.messages)).toEqual(['root', 'c1', 'c2', 'c3']);
        const json = JSON.stringify(result.messages);
        expect(json).not.toContain('"title"');
        expect(json).not.toContain('"card"');
        expect(json).not.toContain('"body"');
        expect(json).toContain('"c1"');
    });

    it('List 模板的 componentId 与 Tabs 的 child 也跟着改', () => {
        const list = compileA2uiExpress(
            'root = Column([list])\nlist = List(_template($/items, row))\nrow = Row([label])\nlabel = Text($label)\n$/items = [{label: "a"}]',
            'exp_norm_list',
        );
        if ('error' in list) throw new Error(list.error);
        expect(componentIds(list.messages)).toEqual(['root', 'c1', 'c2', 'c3']);
        const listJson = JSON.stringify(list.messages);
        expect(listJson).not.toContain('"row"');
        expect(listJson).toContain('"componentId":"c2"');

        const tabs = compileA2uiExpress(
            'root = Tabs([{title: "一", child: t1}, {title: "二", child: t2}])\nt1 = Text("A")\nt2 = Text("B")',
            'exp_norm_tabs',
        );
        if ('error' in tabs) throw new Error(tabs.error);
        expect(componentIds(tabs.messages)).toEqual(['root', 'c1', 'c2']);
        const tabsJson = JSON.stringify(tabs.messages);
        expect(tabsJson).not.toContain('"t1"');
        expect(tabsJson).not.toContain('"t2"');
    });

    it('校验报错仍用模型自己的名字；别名根也一并规范化', () => {
        const dup = compileA2uiExpress(
            'root = Column([h, c1, t1])\nh = Text("标题")\nc1 = Card(t1)\nt1 = Text("正文")',
            'exp_norm_dup',
        );
        if (!('error' in dup)) throw new Error('重复引用应当编译失败');
        expect(dup.error).toContain('t1');

        const alias = compileA2uiExpress('root = col\ncol = Column([t1])\nt1 = Text("你好")', 'exp_norm_alias');
        if ('error' in alias) throw new Error(alias.error);
        expect(componentIds(alias.messages)).toEqual(['root', 'c1']);
        const aliasJson = JSON.stringify(alias.messages);
        expect(aliasJson).not.toContain('"col"');
        expect(aliasJson).toContain('"c1"');
    });

    it('规范化后围栏照常渲染，消息能过官方 MessageProcessor（= A2uiBlock 渲染前那一步）', () => {
        const src = 'root = Column([title, btn])\ntitle = Text($/title)\nbtn = Button(btnText, "primary", Event("ping"))\nbtnText = Text("点我")\n$/title = "hello"';
        const html = render(<A2uiExpressFence code={src} language="a2ui-express" fallback={<pre>FALLBACK</pre>} />);
        expect(html).toContain('data-slot="a2ui-block"');
        expect(html).not.toContain('A2UI Express 编译失败');

        const result = compileA2uiExpress(src, 'exp_norm_processor');
        if ('error' in result) throw new Error(result.error);
        const processor = new MessageProcessor<ReactCatalogComponent>([basicCatalog], () => {});
        expect(() => processor.processMessages(result.messages)).not.toThrow();
        const surfaces = [...processor.model.surfacesMap.values()];
        expect(surfaces).toHaveLength(1);
        expect(surfaces[0]!.rootId).toBe('root');
        expect([...surfaces[0]!.componentsModel.keys]).toEqual(['root', 'c1', 'c2', 'c3']);
    });
});

const RICH_MESSAGES = [
    {
        version: '1.0',
        createSurface: {
            surfaceId: 'rich1',
            catalogId: 'https://copilotkit.ai/a2ui/catalogs/playground/v1',
            components: [
                { id: 'root', component: 'Column', children: ['head', 'table'], gap: 3 },
                { id: 'head', component: 'Heading', text: 'News Search', eyebrow: 'Financial' },
                {
                    id: 'table',
                    component: 'DataTable',
                    title: 'Top Articles',
                    columns: [{ key: 'title', label: 'Headline' }],
                    rows: [{ title: 'Trillium TPU v6e' }],
                },
            ],
            dataModel: {},
        },
    },
];

describe('compileA2uiExpress 组件树唯一引用校验', () => {
    it('重复引用（Card(t1) + Column 又列 t1）直接报错，写清 id 与引用方', () => {
        const result = compileA2uiExpress(
            'root = Column([h, c1, t1])\nh = Text("标题")\nc1 = Card(t1)\nt1 = Text("正文")',
            'exp_dup',
        );
        if (!('error' in result)) throw new Error('重复引用应当编译失败');
        expect(result.error).toContain('t1');
        expect(result.error).toContain('重复引用');
        expect(result.error).toContain('root.children[2]');
        expect(result.error).toContain('c1.child');
    });

    it('围栏：重复引用显示编译失败 + 原代码块，不渲染组件', () => {
        const src = 'root = Column([c1, t1])\nc1 = Card(t1)\nt1 = Text("正文")';
        const html = render(<A2uiExpressFence code={src} language="a2ui-express" fallback={<pre>FALLBACK</pre>} />);
        expect(html).toContain('A2UI Express 编译失败');
        expect(html).toContain('t1');
        expect(html).toContain('FALLBACK');
        expect(html).not.toContain('data-slot="a2ui-block"');
    });

    it('正常树照常渲染（单父引用 / 模板 / Tabs / Modal / 多 surface）', () => {
        const ok = compileA2uiExpress(
            'root = Column([title, card, list])\ntitle = Text("标题")\ncard = Card(body)\nbody = Text("正文")\nlist = List(_template($/items, row))\nrow = Row([label])\nlabel = Text($label)\n$/items = [{label: "a"}]',
            'exp_ok',
        );
        if ('error' in ok) throw new Error(ok.error);
        expect(ok.messages.length).toBeGreaterThan(0);

        const html = render(
            <A2uiExpressFence
                code={'root = Column([title, card])\ntitle = Text("标题")\ncard = Card(t1)\nt1 = Text("正文")'}
                language="a2ui-express"
                fallback={<pre>FALLBACK</pre>}
            />,
        );
        expect(html).toContain('data-slot="a2ui-block"');

        const tabs = compileA2uiExpress(
            'root = Tabs([{title: "一", child: t1}, {title: "二", child: t2}])\nt1 = Text("A")\nt2 = Text("B")',
            'exp_tabs',
        );
        expect('error' in tabs).toBe(false);

        const modal = compileA2uiExpress(
            'root = Column([modal])\nmodal = Modal(trigger, content)\ntrigger = Text("开")\ncontent = Text("内容")',
            'exp_modal',
        );
        expect('error' in modal).toBe(false);

        const two = compileA2uiExpress(
            'surface("a")\nroot = Column([t1])\nt1 = Text("A")\nsurface("b")\nroot = Column([t2])\nt2 = Text("B")',
            'exp_two',
        );
        expect('error' in two).toBe(false);
    });
});

describe('compileA2uiExpress 单值 child 写成数组（Card([t1, t2])）', () => {
    const componentsOf = (messages: unknown[]): Record<string, any>[] =>
        messages.flatMap((message) => {
            const record = message as Record<string, unknown>;
            for (const key of ['createSurface', 'updateComponents']) {
                const holder = record[key] as { components?: Record<string, any>[] } | undefined;
                if (Array.isArray(holder?.components)) return holder.components;
            }
            return [];
        });

    it('Card([t1, t2]) 兜底包成 Column：不再报「组件定义了但没人引用」，产物过官方 MessageProcessor', () => {
        const src = 'root = Column([card])\ncard = Card([t1, t2])\nt1 = Text("一")\nt2 = Text("二")';
        const result = compileA2uiExpress(src, 'exp_card_arr');
        if ('error' in result) throw new Error(result.error);
        const components = componentsOf(result.messages);
        const card = components.find((c) => c.component === 'Card')!;
        const col = components.find((c) => c.id === card.child)!;
        expect(col.component).toBe('Column');
        expect(col.children.map((id: string) => components.find((c) => c.id === id)!.text)).toEqual(['一', '二']);

        const processor = new MessageProcessor<ReactCatalogComponent>([basicCatalog], () => {});
        expect(() => processor.processMessages(result.messages)).not.toThrow();

        const html = render(<A2uiExpressFence code={src} language="a2ui-express" fallback={<pre>FALLBACK</pre>} />);
        expect(html).toContain('data-slot="a2ui-block"');
        expect(html).not.toContain('A2UI Express 编译失败');
    });

    it('Card([t1]) 单个元素直接取那一项；Tabs 的 child 数组同样兜底', () => {
        const one = compileA2uiExpress('root = Column([card])\ncard = Card([t1])\nt1 = Text("只有一段")', 'exp_card_one');
        if ('error' in one) throw new Error(one.error);
        const card = componentsOf(one.messages).find((c) => c.component === 'Card')!;
        expect(typeof card.child).toBe('string');
        expect(componentsOf(one.messages).some((c) => c.component === 'Column' && c.id !== 'root')).toBe(false);

        const tabs = compileA2uiExpress(
            'root = Tabs([{title: "一", child: [t1, t2]}])\nt1 = Text("A")\nt2 = Text("B")',
            'exp_tabs_arr',
        );
        if ('error' in tabs) throw new Error(tabs.error);
        const tab = componentsOf(tabs.messages).find((c) => c.component === 'Tabs')!.tabs[0];
        const col = componentsOf(tabs.messages).find((c) => c.id === tab.child)!;
        expect(col.component).toBe('Column');
        expect(col.children).toHaveLength(2);
    });
});

describe('富组件渲染器（RichA2uiView）', () => {
    it('画 CopilotKit playground 风格组件（Heading / DataTable）', () => {
        const html = render(<RichA2uiView messages={RICH_MESSAGES} />);
        expect(html).toContain('data-style="rich"');
        expect(html).toContain('Financial');
        expect(html).toContain('Trillium TPU v6e');
    });

    it('含富组件（DataTable）的 a2ui 围栏自动走 RichA2uiView（data-style=rich）', () => {
        const html = render(<A2uiJsonFence code={JSON.stringify(RICH_MESSAGES)} language="a2ui" />);
        expect(html).toContain('data-style="rich"');
    });
});

describe('图表富组件（Chart）', () => {
    it('默认表面遇到 Chart 也自动走富组件渲染器（SSR 出占位）', () => {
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
        const html = render(<A2uiJsonFence code={chart} language="a2ui" />);
        expect(html).toContain('data-style="rich"');
        expect(html).toContain('chart-placeholder');
        expect(html).toContain('季度营收');
    });
});
