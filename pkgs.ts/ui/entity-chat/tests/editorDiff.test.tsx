// editorDiff.test.tsx —— 公共「编辑器文本对比」组件（u59）。
//
// 判据：
//   E1 参数化 YAML 化：`format` 把原文排成显示文本再 diff（缺省原样）
//   E2 参数化层次折叠：`depthOf` / `foldTo` 决定右上角「展开 N/M」出现与层数（不给 = 没有按钮）
//   E3 没有 `before`（没有上一步）⇒ 单栏全文，不并排
//   E4 两处调用方（下次请求 / 执行请求详情）共用同一份 `YAML_DIFF_FORMAT`
//
// 交互（点击展开下一层）用 SSR 测不到，这里钉渲染出的结构与文案；折叠纯函数见 rawYaml.test。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { EditorDiff, YAML_DIFF_FORMAT } from '../src/components/EditorDiff';

const BEFORE = JSON.stringify({
    model: 'old-model',
    messages: [{ role: 'user', content: '你好' }],
});
const AFTER = JSON.stringify({
    model: 'new-model',
    messages: [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '在' },
    ],
});

describe('E1 参数化排版', () => {
    it('YAML_DIFF_FORMAT 把请求 JSON 排成 YAML 再比（能看到改了哪行）', () => {
        const html = renderToStaticMarkup(
            <EditorDiff before={BEFORE} after={AFTER} format={YAML_DIFF_FORMAT} />,
        );
        expect(html).toContain('model: new-model');
        expect(html).toContain('model: old-model');
        expect(html).toContain('- role: assistant');
        expect(html).toContain('bg-primary/10'); // 新增行
    });

    it('缺省原样：不给 format 就按原文行比', () => {
        const html = renderToStaticMarkup(<EditorDiff before={'a: 1\nb: 2'} after={'a: 1\nb: 3'} />);
        expect(html).toContain('b: 2');
        expect(html).toContain('b: 3');
        expect(html).not.toContain('展开');
    });

    it('自定义 format 会被应用（参数化，不是写死 YAML）', () => {
        const upper = { format: (raw: string) => raw.toUpperCase() };
        const html = renderToStaticMarkup(<EditorDiff before={'old'} after={'new'} format={upper} />);
        expect(html).toContain('OLD');
        expect(html).toContain('NEW');
    });
});

describe('E2 参数化层次折叠', () => {
    it('YAML 给 depthOf/foldTo ⇒ 出「展开 N/M」按钮', () => {
        const html = renderToStaticMarkup(
            <EditorDiff before={BEFORE} after={AFTER} format={YAML_DIFF_FORMAT} />,
        );
        expect(html).toMatch(/展开 \d+\/\d+/);
    });

    it('自定义 depthOf/foldTo 决定层数（4 空格一层 = 4 层）', () => {
        const indent = (line: string): number => /^ */.exec(line)?.[0].length ?? 0;
        const custom = {
            format: (raw: string) => raw,
            depthOf: (text: string) => Math.max(...text.split('\n').map(indent)),
            foldTo: (text: string, level: number) =>
                text
                    .split('\n')
                    .filter((line) => indent(line) <= level)
                    .join('\n'),
        };
        const html = renderToStaticMarkup(
            <EditorDiff after={'a\n  b\n    c\n      d'} format={custom} />,
        );
        expect(html).toContain('展开 6/6');
    });
});

describe('E3 没有 before = 单栏全文', () => {
    it('只渲染本份正文（不并排）', () => {
        const html = renderToStaticMarkup(<EditorDiff after={AFTER} format={YAML_DIFF_FORMAT} />);
        expect(html).toContain('new-model');
        expect(html).toContain('model:');
        expect(html).toContain('assistant');
        expect(html).not.toContain('行未变');
        expect(html).not.toContain('grid-cols-2');
    });

    it('after 也没有 ⇒ 显示空态文案', () => {
        const html = renderToStaticMarkup(<EditorDiff empty="（请求体是空的）" />);
        expect(html).toContain('（请求体是空的）');
    });
});

describe('E4 YAML_DIFF_FORMAT 自身', () => {
    it('format / depthOf / foldTo 三个都能用', () => {
        const formatted = YAML_DIFF_FORMAT.format(JSON.stringify({ a: { b: 'c' } }));
        expect(formatted.split('\n')).toEqual(['a:', '  b: c']);
        expect(YAML_DIFF_FORMAT.depthOf?.(formatted)).toBe(1);
        expect(YAML_DIFF_FORMAT.foldTo?.(formatted, 0)).toBe('a:');
    });
});
