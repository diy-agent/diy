// citationRefs —— 正文引用记号的识别（2026-12-10）
//
// 语法（2026-12-20 统一）：「`#` 留给 GitHub」—— 裸 `#2` = GitHub PR/issue；
// 我们自己的带字母前缀：`#B2` = 批 2、`#W3` = WorkItem 3（旧 `u3` 兼容）、`t23` = 任务。
// 这里只测**纯函数**（splitCitations + 插件对 mdast 的改写），不渲染 React。

import { describe, expect, it } from 'vitest';

import { remarkCitations, splitCitations } from '../src/markdown/citationRefs';

describe('splitCitations：批号（#B 前缀）与WorkItem号（#W 前缀，2026-12-20）', () => {
    it('`#B2` 是批号、`#W3` 是WorkItem号', () => {
        expect(splitCitations('看 #B2 和 #W3')).toEqual([
            { type: 'text', value: '看 ' },
            { type: 'cite', token: { kind: 'batch', value: '2', text: '#B2' } },
            { type: 'text', value: ' 和 ' },
            { type: 'cite', token: { kind: 'goal', value: '3', text: '#W3' } },
        ]);
    });

    it('旧写法 `#R3` 仍认（同名 WorkItem 号，2026-12-27 改名前的写法）', () => {
        expect(splitCitations('看 #R3')).toEqual([
            { type: 'text', value: '看 ' },
            { type: 'cite', token: { kind: 'goal', value: '3', text: '#R3' } },
        ]);
    });

    it('不带字母前缀的 `#2` 仍归 GitHub PR/issue', () => {
        expect(splitCitations('见 #2')).toEqual([
            { type: 'text', value: '见 ' },
            { type: 'cite', token: { kind: 'gh', value: '2', text: '#2' } },
        ]);
    });

    it('紧贴字母数字的不认（`x#B2` / `x#W3` / `#B2x`）', () => {
        for (const text of ['x#B2', 'x#W3', '#B2x', '#W3x']) {
            expect(splitCitations(text)).toEqual([{ type: 'text', value: text }]);
        }
    });
});

describe('splitCitations：WorkItem号（u 前缀，兼容旧写法）', () => {
    it('`u23` 是WorkItem号', () => {
        expect(splitCitations('看 u23 那条')).toEqual([
            { type: 'text', value: '看 ' },
            { type: 'cite', token: { kind: 'goal', value: '23', text: 'u23' } },
            { type: 'text', value: ' 那条' },
        ]);
    });

    it('句首 / 句尾 / 中文标点相邻都能认出', () => {
        for (const text of ['u7 是什么', '见 u7。', '（u7）']) {
            const cites = splitCitations(text).filter((part) => part.type === 'cite');
            expect(cites).toHaveLength(1);
            expect(cites[0]).toMatchObject({ token: { kind: 'goal', value: '7' } });
        }
    });

    it('`wordu7` / `du7` 不认（前面必须是分隔符）', () => {
        for (const text of ['wordu7', 'du7']) {
            expect(splitCitations(text)).toEqual([{ type: 'text', value: text }]);
        }
    });
});

describe('splitCitations：任务号（t 前缀）', () => {
    it('`t76` 是任务号', () => {
        expect(splitCitations('t76 那条')).toEqual([
            { type: 'cite', token: { kind: 'task', value: '76', text: 't76' } },
            { type: 'text', value: ' 那条' },
        ]);
    });

    it('`t76x` / `xt76` 不认', () => {
        for (const text of ['t76x', 'xt76']) {
            expect(splitCitations(text)).toEqual([{ type: 'text', value: text }]);
        }
    });
});

describe('splitCitations：任务提及（@ 号，2026-12-20）', () => {
    it('`@1` 是任务提及记号', () => {
        expect(splitCitations('@1 发消息给他')).toEqual([
            { type: 'cite', token: { kind: 'mention', value: '1', text: '@1' } },
            { type: 'text', value: ' 发消息给他' },
        ]);
        expect(splitCitations('看下 @23 那条')).toEqual([
            { type: 'text', value: '看下 ' },
            { type: 'cite', token: { kind: 'mention', value: '23', text: '@23' } },
            { type: 'text', value: ' 那条' },
        ]);
    });

    it('邮箱 / 紧贴字母数字的 `@1` 不认', () => {
        for (const text of ['foo@1.com', 'x@1', '@1a']) {
            expect(splitCitations(text)).toEqual([{ type: 'text', value: text }]);
        }
    });
});

describe('splitCitations：裸 #n 交还 GitHub', () => {
    it('`#962` 是 PR/issue', () => {
        expect(splitCitations('见 #962')).toEqual([
            { type: 'text', value: '见 ' },
            { type: 'cite', token: { kind: 'gh', value: '962', text: '#962' } },
        ]);
    });

    it('`word#962` / `## 962` / `#/962` 都不认（锚点、标题、颜色别进来）', () => {
        for (const text of ['x#962', '## 962', '#/962']) {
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
            { type: 'cite', token: { kind: 'gh', value: '1', text: '#1' } },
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

    it('段落里的 `u23` 被换成 link 节点', () => {
        const tree = {
            type: 'root',
            children: [{ type: 'paragraph', children: [{ type: 'text', value: '看 u23' }] }],
        };
        remarkCitations()(tree);
        expect(walk(tree)).toEqual({
            type: 'root',
            children: [
                {
                    type: 'paragraph',
                    children: [
                        { type: 'text', value: '看 ' },
                        { type: 'link', url: 'goal:23', children: [{ type: 'text', value: 'u23' }] },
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
