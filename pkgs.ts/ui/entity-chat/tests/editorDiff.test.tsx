// editorDiff.test.tsx —— 公共「编辑器文本对比」组件（u59）。
//
// 判据：
//   E1 参数化 YAML 化：`format` 把原文排成显示文本再 diff（缺省原样）
//   E2 参数化层次折叠：`depthOf` 决定右上角「展开 N/M」出现与层数（不给 = 没有按钮）
//   E3 没有 `before`（没有上一步）⇒ 单栏全文，不并排
//   E4 两处调用方（下次请求 / 执行请求详情）共用同一份 `YAML_DIFF_FORMAT`
//
// 2026-12-18 起内部换成 CodeMirror 6：SSR 只渲染挂载容器，正文由编辑器挂载后显示；
// 这里钉「外壳 + 按钮 + 空态」，折叠计算见 codeLines.test。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
    EditorDiff,
    JSON_DIFF_FORMAT,
    prettyJsonText,
    REQUEST_DIFF_VIEWS,
    YAML_DIFF_FORMAT,
} from '../src/components/EditorDiff';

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
        const before = YAML_DIFF_FORMAT.format(BEFORE);
        const after = YAML_DIFF_FORMAT.format(AFTER);
        expect(before).toContain('model: old-model');
        expect(after).toContain('model: new-model');
        expect(after).toContain('- role: assistant');
        const html = renderToStaticMarkup(
            <EditorDiff before={BEFORE} after={AFTER} format={YAML_DIFF_FORMAT} />,
        );
        expect(html).toContain('data-cm-pane="diff"');
    });

    it('缺省原样：不给 format 就按原文行比（没有层次折叠按钮）', () => {
        const html = renderToStaticMarkup(<EditorDiff before={'a: 1\nb: 2'} after={'a: 1\nb: 3'} />);
        expect(html).not.toContain('展开');
        expect(html).toContain('data-cm-pane="diff"');
    });

    it('自定义 format 会被应用（参数化，不是写死 YAML）', () => {
        const upper = { format: (raw: string) => raw.toUpperCase() };
        expect(upper.format('old')).toBe('OLD');
        const html = renderToStaticMarkup(<EditorDiff before={'old'} after={'new'} format={upper} />);
        expect(html).toContain('data-cm-pane="diff"');
    });
});

describe('E2 参数化层次折叠', () => {
    it('YAML 给 depthOf ⇒ 出「展开 N/M」按钮', () => {
        const html = renderToStaticMarkup(
            <EditorDiff before={BEFORE} after={AFTER} format={YAML_DIFF_FORMAT} />,
        );
        expect(html).toMatch(/展开 \d+\/\d+/);
    });

    it('两侧都有时出「只看右侧」切换按钮（默认并排）', () => {
        const html = renderToStaticMarkup(
            <EditorDiff before={BEFORE} after={AFTER} format={YAML_DIFF_FORMAT} />,
        );
        expect(html).toContain('只看右侧');
        expect(html).not.toContain('并排对比');
    });

    it('自定义 depthOf 决定层数（深度值 = 6 ⇒ 展开 6/6）', () => {
        const indent = (line: string): number => /^ */.exec(line)?.[0].length ?? 0;
        const custom = {
            format: (raw: string) => raw,
            depthOf: (text: string) => Math.max(...text.split('\n').map(indent)),
        };
        const html = renderToStaticMarkup(
            <EditorDiff after={'a\n  b\n    c\n      d'} format={custom} />,
        );
        expect(html).toContain('展开 6/6');
    });
});

describe('E3 没有 before = 单栏全文', () => {
    it('只渲染单栏（不并排）；不出「只看右侧」切换按钮', () => {
        const html = renderToStaticMarkup(<EditorDiff after={AFTER} format={YAML_DIFF_FORMAT} />);
        expect(html).toContain('data-cm-pane="single"');
        expect(html).not.toContain('data-cm-pane="diff"');
        expect(html).not.toContain('只看右侧');
    });

    it('after 也没有 ⇒ 显示空态文案', () => {
        const html = renderToStaticMarkup(<EditorDiff empty="（请求体是空的）" />);
        expect(html).toContain('（请求体是空的）');
    });
});

describe('E5 双视图（YAML / 原始 JSON）', () => {
    it('REQUEST_DIFF_VIEWS 带 YAML + 原始 JSON 两个视图，缺省 YAML', () => {
        expect(REQUEST_DIFF_VIEWS.map((view) => view.label)).toEqual(['YAML', '原始 JSON']);
        const html = renderToStaticMarkup(
            <EditorDiff before={BEFORE} after={AFTER} views={REQUEST_DIFF_VIEWS} />,
        );
        expect(html).toContain('YAML');
        expect(html).toContain('原始 JSON');
        expect(html).toMatch(/aria-pressed="true"[^>]*>YAML/);
    });

    it('JSON_DIFF_FORMAT 把紧凑 JSON 缩进成多行（能逐行 diff），解不出来原样返回', () => {
        expect(prettyJsonText('{"a":1,"b":[2]}')).toBe('{\n  "a": 1,\n  "b": [\n    2\n  ]\n}');
        expect(JSON_DIFF_FORMAT.format(BEFORE).split('\n').length).toBeGreaterThan(1);
        expect(prettyJsonText('<html>502</html>')).toBe('<html>502</html>');
    });

    it('单视图（不给 views）不出视图切换按钮', () => {
        const html = renderToStaticMarkup(<EditorDiff before={BEFORE} after={AFTER} format={YAML_DIFF_FORMAT} />);
        expect(html).not.toContain('原始 JSON');
    });
});

describe('E4 YAML_DIFF_FORMAT 自身', () => {
    it('format / depthOf / language 都能用', () => {
        const formatted = YAML_DIFF_FORMAT.format(JSON.stringify({ a: { b: 'c' } }));
        expect(formatted.split('\n')).toEqual(['a:', '  b: c']);
        expect(YAML_DIFF_FORMAT.depthOf?.(formatted)).toBe(1);
        expect(YAML_DIFF_FORMAT.language).toBe('yaml');
    });
});
