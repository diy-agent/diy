// @vitest-environment happy-dom
// mermaidErrorRender.test.tsx —— 渲染失败不能让页面堆 mermaid 自己的错误图（插 document.body），
// 且 subgraph 标题带括号的常见写法要能自动加引号救回。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MermaidBlock, normalizeMermaid } from '@diy-agent/a2ui';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const until = async (fn: () => boolean, ms = 20000): Promise<void> => {
    const start = Date.now();
    while (!fn()) {
        if (Date.now() - start > ms) throw new Error('wait timeout');
        await act(async () => {
            await new Promise((r) => setTimeout(r, 50));
        });
    }
};

const mount = async (code: string): Promise<void> => {
    await act(async () => {
        root.render(<MermaidBlock code={code} fallback={<pre data-fallback="1">FALLBACK</pre>} />);
    });
};

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('normalizeMermaid', () => {
    it('subgraph 标题含括号时加引号，已加引号 / 普通标题 / 其他行不动', () => {
        expect(normalizeMermaid('flowchart LR\n  subgraph 保持不变（核心不动）\n    A --> B\n  end')).toBe(
            'flowchart LR\n  subgraph "保持不变（核心不动）"\n    A --> B\n  end',
        );
        expect(normalizeMermaid('flowchart LR\n  subgraph "A (B)"\n    A --> B\n  end')).toBe(
            'flowchart LR\n  subgraph "A (B)"\n    A --> B\n  end',
        );
        expect(normalizeMermaid('flowchart LR\n  subgraph 核心\n    A --> B\n  end')).toBe(
            'flowchart LR\n  subgraph 核心\n    A --> B\n  end',
        );
        expect(normalizeMermaid('flowchart LR\n  A["x (y)"] --> B')).toBe('flowchart LR\n  A["x (y)"] --> B');
    });
});

describe('MermaidBlock 渲染失败兜底', () => {
    it('subgraph 标题带中文括号：自动加引号后出图形，不出错误框', async () => {
        const code = 'flowchart LR\n  subgraph 保持不变（核心不动）\n    RT["agent-runtime"]\n  end\n  RT --> P["agui-compat"]\n';
        await mount(code);
        // happy-dom 里 mermaid.render 的 svg 是空串，所以只断言走了成功分支：出图形容器、不出错误框
        await until(() => container.querySelector('[data-slot="mermaid-graph"]') !== null);
        expect(container.textContent).not.toContain('Mermaid 渲染失败');
    });

    it('真写错：只出块内错误框，不把 mermaid 错误图插进 document.body', async () => {
        await mount('flowchart LR\n  this is not valid mermaid @@@\n');
        await until(() => container.textContent?.includes('Mermaid 渲染失败') === true);
        expect(container.querySelector('[data-fallback="1"]')).not.toBeNull();
        // 页面别处（尤其是 body 末尾）没有 mermaid 自己插的错误图
        expect(document.body.textContent).not.toContain('Syntax error in text');
        expect(document.body.querySelector('[id^="dmermaid-"]')).toBeNull();
    });
});
