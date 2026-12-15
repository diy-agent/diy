// @vitest-environment happy-dom
// richView.test.tsx —— 富组件渲染器的交互 / 边界（review 2026-12-16 补）
//
// 覆盖：空围栏不报错 · 列表模板内相对 @path 的回写与 action context · 18 个 Basic 组件都能画 ·
// 组件环不会栈溢出。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { A2uiExpressFence, A2uiJsonFence } from '../src/fences';
import { RichA2uiView } from '../src/A2uiRichView';
import type { FenceAction } from '../src/types';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const render = (node: React.ReactNode): string => renderToStaticMarkup(<>{node}</>);
const CATALOG = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
    if (root !== undefined) act(() => root!.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
});

function mount(node: React.ReactNode): HTMLDivElement {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root!.render(<>{node}</>));
    return container;
}

/** React 受控 input 走原生 setter + input 事件（happy-dom 下直接改 value 不会触发 onChange） */
function typeInto(input: HTMLInputElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    act(() => {
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

const TEMPLATE_MESSAGES = [
    {
        version: '1.0',
        createSurface: {
            surfaceId: 't1',
            catalogId: CATALOG,
            components: [
                { id: 'root', component: 'Column', children: ['list', 'echo'] },
                { id: 'echo', component: 'Text', text: { '@path': '/items/0/name' } },
                { id: 'list', component: 'Column', children: { componentId: 'row', path: '/items' } },
                { id: 'row', component: 'Row', children: ['field', 'btn'] },
                { id: 'field', component: 'TextField', label: '名字', value: { '@path': 'name' } },
                {
                    id: 'btn',
                    component: 'Button',
                    child: 'btnText',
                    action: { event: { name: 'pick', context: { name: { '@path': 'name' } } } },
                },
                { id: 'btnText', component: 'Text', text: '选它' },
            ],
            dataModel: { items: [{ name: '旧名字' }] },
        },
    },
];

describe('空围栏（流式刚写出 ```a2ui 那一帧）', () => {
    it('只退回 fallback，不报「Express 编译失败」', () => {
        for (const Fence of [A2uiJsonFence, A2uiExpressFence]) {
            const html = render(<Fence code="" language="a2ui" fallback={<pre>FALLBACK</pre>} />);
            expect(html).toContain('FALLBACK');
            expect(html).not.toContain('编译失败');
            const blank = render(<Fence code={'  \n'} language="a2ui" fallback={<pre>FALLBACK</pre>} />);
            expect(blank).toContain('FALLBACK');
            expect(blank).not.toContain('编译失败');
        }
    });
});

describe('列表模板里的相对 @path', () => {
    it('输入回写到模板项（/items/0/name），不是数据模型根上的 name', () => {
        const el = mount(<RichA2uiView messages={TEMPLATE_MESSAGES as never} />);
        const input = el.querySelector('input')!;
        expect(input.value).toBe('旧名字');
        typeInto(input, '新名字');
        expect(input.value).toBe('新名字');
        // 根上绑 /items/0/name 的 Text 跟着变 —— 说明写对了位置
        expect(el.textContent).toContain('新名字');
    });

    it('action 的相对 context 按当前项解析', () => {
        const onAction = vi.fn<(action: FenceAction) => void>();
        const el = mount(<RichA2uiView messages={TEMPLATE_MESSAGES as never} onAction={onAction} />);
        const button = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('选它'))!;
        act(() => {
            button.click();
        });
        expect(onAction).toHaveBeenCalledWith({ name: 'pick', context: { name: '旧名字' } });
    });
});

describe('富组件覆盖全部 18 个 Basic Catalog 组件', () => {
    it('Video / AudioPlayer / DateTimeInput 不再报「未覆盖」', () => {
        const messages = [
            {
                version: '1.0',
                createSurface: {
                    surfaceId: 'b1',
                    catalogId: CATALOG,
                    components: [
                        { id: 'root', component: 'Column', children: ['v', 'a', 'd'] },
                        { id: 'v', component: 'Video', url: 'https://example.com/v.mp4' },
                        { id: 'a', component: 'AudioPlayer', url: 'https://example.com/a.mp3' },
                        { id: 'd', component: 'DateTimeInput', label: '日期', value: '2026-12-16' },
                    ],
                },
            },
        ];
        const html = render(<RichA2uiView messages={messages} />);
        expect(html).not.toContain('未覆盖');
        expect(html).toContain('<video');
        expect(html).toContain('<audio');
        expect(html).toContain('type="date"');
    });

    it('简写容错：DataTable columns 可以是字符串、ChoicePicker options 可以是字符串数组', () => {
        const messages = [
            {
                version: '1.0',
                createSurface: {
                    surfaceId: 'b2',
                    catalogId: CATALOG,
                    components: [
                        { id: 'root', component: 'Column', children: ['table', 'pick'] },
                        {
                            id: 'table',
                            component: 'DataTable',
                            columns: ['name', 'score'],
                            rows: [{ name: '甲', score: 3 }],
                        },
                        { id: 'pick', component: 'ChoicePicker', options: ['A', 'B'], value: ['A'] },
                    ],
                },
            },
        ];
        const html = render(<RichA2uiView messages={messages} />);
        expect(html).toContain('甲');
        expect(html).toContain('score');
        expect(html).toContain('>A<');
    });
});

describe('组件环保护', () => {
    it('自环节点不会栈溢出，而是显示「嵌套过深」', () => {
        const messages = [
            {
                version: '1.0',
                createSurface: {
                    surfaceId: 'c1',
                    catalogId: CATALOG,
                    components: [
                        { id: 'root', component: 'Column', children: ['root'] },
                    ],
                },
            },
        ];
        const html = render(<RichA2uiView messages={messages} />);
        expect(html).toContain('嵌套过深');
    });
});
