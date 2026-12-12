// citationRefs —— 正文引用记号的识别（2026-12-10）
//
// 用户拍板的语法（2026-12-12 改）：「`#n` 默认 = 需求」—— 裸 `#23` 是需求号，
// 任务写双井号 `##76`；PR 必须写 `PR #787` / `gh#787`。
// 这里只测**纯函数**（splitCitations + 插件对 mdast 的改写），不渲染 React。

import { describe, expect, it } from 'vitest';

import { remarkCitations, splitCitations } from '../src/markdown/citationRefs';

describe('splitCitations：需求号（默认）', () => {
    it('裸 `#23` 是需求号', () => {
        expect(splitCitations('看 #23 那条')).toEqual([
            { type: 'text', value: '看 ' },
            { type: 'cite', token: { kind: 'goal', value: '23', text: '#23' } },
            { type: 'text', value: ' 那条' },
        ]);
    });

    it('句首 / 句尾 / 中文标点相邻都能认出', () => {
        for (const text of ['#7 是什么', '见 #7。', '（#7）']) {
            const cites = splitCitations(text).filter((part) => part.type === 'cite');
            expect(cites).toHaveLength(1);
            expect(cites[0]).toMatchObject({ token: { kind: 'goal', value: '7' } });
        }
    });

    it('`word#7` / `## 7` / `#/7` 都不认（锚点、列表、颜色别进来）', () => {
        for (const text of ['x#7', '## 7', '#/7']) {
            expect(splitCitations(text)).toEqual([{ type: 'text', value: text }]);
        }
    });
});

describe('splitCitations：任务号（双井号）', () => {
    it('`##76` 是任务号', () => {
        expect(splitCitations('##76 那条')).toEqual([
            { type: 'cite', token: { kind: 'task', value: '76', text: '##76' } },
            { type: 'text', value: ' 那条' },
        ]);
    });

    it('`###` 与 `word##7` 都不认（标题、锚点）', () => {
        for (const text of ['### 7', 'x##7']) {
            expect(splitCitations(text)).toEqual([{ type: 'text', value: text }]);
        }
    });
});

describe('splitCitations：PR', () => {
    it('`PR #787` / `gh#787` 都是 PR，且不会被当成任务号', () => {
        const a = splitCitations('PR #787 已合');
        expect(a[0]).toMatchObject({ type: 'cite', token: { kind: 'gh', value: '787', text: 'PR #787' } });
        const b = splitCitations('gh#787');
        expect(b[0]).toMatchObject({ type: 'cite', token: { kind: 'gh', value: '787' } });
    });

    it('`PR` 紧跟字母时不认（`DSPR #1` 这种拼写不该被吃）', () => {
        expect(splitCitations('DSPR #1')).toEqual([
            { type: 'text', value: 'DSPR ' },
            { type: 'cite', token: { kind: 'goal', value: '1', text: '#1' } },
        ]);
    });
});

describe('splitCitations：仓库路径', () => {
    it('`docs/plans/x.md` 认成 path，且整段只出一个引用', () => {
        expect(splitCitations('见 docs/plans/2026-12-10-x.md')).toEqual([
            { type: 'text', value: '见 ' },
            { type: 'cite', token: { kind: 'path', value: 'docs/plans/2026-12-10-x.md', text: 'docs/plans/2026-12-10-x.md' } },
        ]);
    });

    it('没有扩展名的目录不认（`docs/plans` 是目录，不是文件）', () => {
        expect(splitCitations('docs/plans 里')).toEqual([{ type: 'text', value: 'docs/plans 里' }]);
    });
});

describe('remarkCitations：只动 text 节点', () => {
    const walk = (node: unknown): unknown =>
        JSON.parse(JSON.stringify(node, (key, value: unknown) => (key === 'position' ? undefined : value)));

    it('段落里的 `#23` 被换成 link 节点', () => {
        const tree = {
            type: 'root',
            children: [{ type: 'paragraph', children: [{ type: 'text', value: '看 #23' }] }],
        };
        remarkCitations()(tree);
        expect(walk(tree)).toEqual({
            type: 'root',
            children: [
                {
                    type: 'paragraph',
                    children: [
                        { type: 'text', value: '看 ' },
                        { type: 'link', url: 'goal:23', children: [{ type: 'text', value: '#23' }] },
                    ],
                },
            ],
        });
    });

    it('行内代码与代码块里的记号原样保留（不能把代码改成链接）', () => {
        const tree = {
            type: 'root',
            children: [
                { type: 'paragraph', children: [{ type: 'inlineCode', value: '#23' }] },
                { type: 'code', lang: null, value: 'PR #787' },
            ],
        };
        remarkCitations()(tree);
        expect(walk(tree)).toEqual({
            type: 'root',
            children: [
                { type: 'paragraph', children: [{ type: 'inlineCode', value: '#23' }] },
                { type: 'code', lang: null, value: 'PR #787' },
            ],
        });
    });

    it('已有链接里的文字不再拆（chip 里不套 chip）', () => {
        const tree = {
            type: 'root',
            children: [
                {
                    type: 'paragraph',
                    children: [
                        { type: 'link', url: 'https://example.com', children: [{ type: 'text', value: '#23' }] },
                    ],
                },
            ],
        };
        remarkCitations()(tree);
        expect(walk(tree)).toEqual({
            type: 'root',
            children: [
                {
                    type: 'paragraph',
                    children: [
                        { type: 'link', url: 'https://example.com', children: [{ type: 'text', value: '#23' }] },
                    ],
                },
            ],
        });
    });
});
