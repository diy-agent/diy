// 地址的序列化 / 解析：`/chat/task/t-001` 这一层是「现在在看哪儿」的唯一真相。
//
// 锁的是四件事：
//   1. 往返不丢（含带 `:` 的 id、带 `/` 的 id、中文）；
//   2. `kind:local` 展开成两段（`/chat/task/t-001`），没有冒号的 id 仍是一段；
//   3. 认不得的输入**静默**返回 undefined（首屏 `/`、另一个 HTML 入口 `/perf.html`、手滑的书签）；
//   4. 不在 encode 侧产出 `%3A` 之外的怪东西，也不产出尾斜杠 / 空段。

import { describe, expect, it } from 'vitest';

import {
    addressOf,
    DEFAULT_PAGE,
    formatAddress,
    isCanonicalPath,
    knownPage,
    parseAddress,
    pickAddress,
    registerPage,
    chatAddressOf,
    entityAddressOf,
    canonicalEntityAddress,
    chatOfEntityAddress,
    resolveLegacyWorkAddress,
    workAddressOf,
    sameAddress,
    type NavAddress,
} from '../src/address';

describe('formatAddress / parseAddress —— 往返', () => {
    it('kind:local 拆成两段（冒号不进地址栏）', () => {
        expect(formatAddress(addressOf('chat', 'task:t-001'))).toBe('/chat/task/t-001');
        expect(parseAddress('/chat/task/t-001')).toEqual({ page: 'chat', id: 'task:t-001' });
        expect(formatAddress(addressOf('chat', 'proj:diy'))).toBe('/chat/proj/diy');
        expect(parseAddress('/chat/proj/diy')).toEqual({ page: 'chat', id: 'proj:diy' });
    });

    it('没有冒号的 id（运行时新建）保持一段', () => {
        expect(formatAddress(addressOf('chat', 'task-mf3k2ab'))).toBe('/chat/task-mf3k2ab');
        expect(parseAddress('/chat/task-mf3k2ab')).toEqual({ page: 'chat', id: 'task-mf3k2ab' });
    });

    it('老地址（冒号没展开）仍然解析得回来 —— 已贴出去的链接不烂', () => {
        expect(parseAddress('/chat/task:t-001')).toEqual({ page: 'chat', id: 'task:t-001' });
        expect(parseAddress('/chat/proj:diy')).toEqual({ page: 'chat', id: 'proj:diy' });
    });

    it('更老的 `/room/...` 路径（Room → Chat 改名之前）也归一成 chat —— 链接不烂', () => {
        expect(parseAddress('/room/task/t-001')).toEqual({ page: 'chat', id: 'task:t-001' });
        expect(parseAddress('/room/task:t-001')).toEqual({ page: 'chat', id: 'task:t-001' });
        expect(parseAddress('/room/task-mf3k2ab')).toEqual({ page: 'chat', id: 'task-mf3k2ab' });
    });

    it('local 里的斜杠被转义，回来还是同一个 id（task:projects/1/tasks/1）', () => {
        const path = formatAddress(addressOf('chat', 'task:projects/1/tasks/1'));
        expect(path).toBe('/chat/task/projects%2F1%2Ftasks%2F1');
        expect(parseAddress(path)).toEqual({ page: 'chat', id: 'task:projects/1/tasks/1' });
    });

    it('没有 kind 前缀、纯路径的 id 也往返（只是地址不好看）', () => {
        const path = formatAddress(addressOf('chat', 'projects/1/tasks/1'));
        expect(path).toBe('/chat/projects%2F1%2Ftasks%2F1');
        expect(parseAddress(path)).toEqual({ page: 'chat', id: 'projects/1/tasks/1' });
    });

    it('只换第一个冒号（`a:b:c` → 两段，local 里的冒号保留）', () => {
        const path = formatAddress(addressOf('chat', 'a:b:c'));
        expect(path).toBe('/chat/a/b:c');
        expect(parseAddress(path)).toEqual({ page: 'chat', id: 'a:b:c' });
    });

    it('中文 id 往返一致（地址栏显示原文，pathname 拿回编码后的）', () => {
        const path = formatAddress(addressOf('chat', '任务-一'));
        expect(parseAddress(path)).toEqual({ page: 'chat', id: '任务-一' });
        expect(parseAddress(encodeURI(path))).toEqual({ page: 'chat', id: '任务-一' });
    });

    it('别的页也走同一条路（page 不是枚举）', () => {
        expect(parseAddress('/task-run/task/t-001')).toEqual({ page: 'task-run', id: 'task:t-001' });
        expect(parseAddress('/film/film-run/r-3')).toEqual({ page: 'film', id: 'film-run:r-3' });
    });

    it('# 和 ? 在 id 里被转义，不会被当成片段 / 查询', () => {
        const path = formatAddress(addressOf('chat', 'a#b?c'));
        expect(path).toBe('/chat/a%23b%3Fc');
        expect(parseAddress(path)).toEqual({ page: 'chat', id: 'a#b?c' });
    });

    it('退化 id（开头 / 结尾是冒号）：不拆段、不产出空段，照样往返', () => {
        expect(formatAddress(addressOf('chat', 'task:'))).toBe('/chat/task:');
        expect(parseAddress('/chat/task:')).toEqual({ page: 'chat', id: 'task:' });
        expect(formatAddress(addressOf('chat', ':t-001'))).toBe('/chat/:t-001');
        expect(parseAddress('/chat/:t-001')).toEqual({ page: 'chat', id: ':t-001' });
    });
});

describe('parseAddress —— 认不得就返回 undefined，不抛', () => {
    it('首屏 / 与空串', () => {
        expect(parseAddress('/')).toBeUndefined();
        expect(parseAddress('')).toBeUndefined();
    });

    it('只有 page 没有 id', () => {
        expect(parseAddress('/chat')).toBeUndefined();
        expect(parseAddress('/chat/')).toBeUndefined();
    });

    it('另一个 HTML 入口（多入口页面不该被当成地址）', () => {
        expect(parseAddress('/perf.html')).toBeUndefined();
        expect(parseAddress('/stops.html')).toBeUndefined();
    });

    it('查询串 / 片段不算位置', () => {
        expect(parseAddress('/chat/task/t-001?debug=1')).toEqual({ page: 'chat', id: 'task:t-001' });
        expect(parseAddress('/chat/task/t-001#top')).toEqual({ page: 'chat', id: 'task:t-001' });
    });

    it('坏编码按原样收下（地址栏是用户能改的输入）', () => {
        expect(parseAddress('/chat/%zz')).toEqual({ page: 'chat', id: '%zz' });
    });
});

describe('sameAddress —— 防重复导航', () => {
    it('同 page 同 id 才算同一个位置', () => {
        expect(sameAddress(addressOf('chat', 'a'), addressOf('chat', 'a'))).toBe(true);
        expect(sameAddress(addressOf('chat', 'a'), addressOf('task-run', 'a'))).toBe(false);
        expect(sameAddress(addressOf('chat', 'a'), addressOf('chat', 'b'))).toBe(false);
    });

    it('undefined 只和 undefined 相等', () => {
        expect(sameAddress(undefined, undefined)).toBe(true);
        expect(sameAddress(undefined, addressOf('chat', 'a'))).toBe(false);
    });
});

describe('chatAddressOf', () => {
    it('chat id 直接当 id，不重复记 kind', () => {
        expect(chatAddressOf({ id: 'proj:diy' })).toEqual({ page: 'chat', id: 'proj:diy' });
        expect(formatAddress(chatAddressOf({ id: 'proj:diy' }))).toBe('/chat/proj/diy');
    });
});

describe('isCanonicalPath —— 一个位置只能有一个地址', () => {
    it('规范写法不重写；老写法（冒号没展开）要被收编', () => {
        const target = addressOf('chat', 'task:t-001');
        expect(isCanonicalPath('/chat/task/t-001', target)).toBe(true);
        // 老地址指向同一处，但写法不是规范形态 —— 出口必须纠正，否则两种写法永久并存
        expect(isCanonicalPath('/chat/task:t-001', target)).toBe(false);
    });

    it('浏览器把中文编成 %XX 不算「写法变了」，否则每次刷新都多一次 replaceState', () => {
        const target = addressOf('chat', 'task:中文');
        const canonical = formatAddress(target);
        expect(isCanonicalPath(canonical, target)).toBe(true);
        expect(isCanonicalPath(encodeURI(canonical), target)).toBe(true);
        expect(isCanonicalPath('/chat/task/别的', target)).toBe(false);
    });
});

describe('点段 —— 浏览器会吃掉 `.` / `..`（连 `%2E` 也吃），必须换前缀', () => {
    it('`.` / `..` 段加 `~` 前缀，parse 回来还是原来的 id', () => {
        const dotted = formatAddress(addressOf('chat', '.:x'));
        expect(dotted).toBe('/chat/~./x');
        expect(parseAddress(dotted)).toEqual({ page: 'chat', id: '.:x' });
        expect(formatAddress(addressOf('chat', '..'))).toBe('/chat/~..');
        expect(parseAddress('/chat/~..')).toEqual({ page: 'chat', id: '..' });
    });

    it('`%2E` 不能用在地址里 —— WHATWG 把 `%2E` 单段当「本层」忽略（这条是回归锁）', () => {
        // 不是为了验证我们支持 %2E，而是记住为什么放弃它：浏览器会把这一段吃掉
        expect(formatAddress(addressOf('chat', '.:x'))).not.toContain('%2E');
    });

    it('只转义整段是点的情况（`.hidden` 不是特殊段）', () => {
        expect(formatAddress(addressOf('chat', 'task:.hidden'))).toBe('/chat/task/.hidden');
        // 真以 `~.` 开头的 id：`~` 先被编成 %7E，不会被误认成点转义
        expect(parseAddress(formatAddress(addressOf('chat', '~.x')))).toEqual({ page: 'chat', id: '~.x' });
        expect(formatAddress(addressOf('chat', '~'))).toBe('/chat/%7E');
        expect(parseAddress('/chat/%7E')).toEqual({ page: 'chat', id: '~' });
    });
});

describe('实体页短编号地址（Work #274 u8）', () => {
    it('项目行有 number → /project/<number>；没编号时退回原 id（老数据不烂）', () => {
        expect(entityAddressOf({ id: '01a29763-58e0-7a0e-a590-e147e516467c', type: 'project', number: 3 })).toEqual({
            page: 'project',
            id: '3',
        });
        expect(formatAddress(entityAddressOf({ id: 'proj:diy', type: 'project' }))).toBe('/project/diy');
        expect(entityAddressOf({ id: 'task-1', type: 'task', projectId: '01a2-x' })).toEqual({
            page: 'project',
            id: '01a2-x',
        });
    });

    it('旧的长 id 链接能反查到项目，并归一到短编号；同一位置的两种写法都认', () => {
        const chats = [{ id: '01a29763-58e0-7a0e-a590-e147e516467c', type: 'project', number: 3 }];
        expect(chatOfEntityAddress(addressOf('project', '01a29763-58e0-7a0e-a590-e147e516467c'), chats)).toBe(
            chats[0],
        );
        expect(chatOfEntityAddress(addressOf('project', '3'), chats)).toBe(chats[0]);
        expect(
            canonicalEntityAddress(addressOf('project', '01a29763-58e0-7a0e-a590-e147e516467c'), chats),
        ).toEqual(addressOf('project', '3'));
        expect(canonicalEntityAddress(addressOf('chat', 'x'), chats)).toEqual(addressOf('chat', 'x'));
    });
});

describe('knownPage —— 未注册的页就是坏地址', () => {
    it('只有 chat 已注册；注册后认得', () => {
        expect(knownPage('chat')).toBe(true);
        expect(knownPage('foo')).toBe(false);
        expect(knownPage('')).toBe(false);
        registerPage('task-run');
        expect(knownPage('task-run')).toBe(true);
    });
});

describe('pickAddress —— 刷新后落哪儿（三步优先级）', () => {
    const chats = [{ id: 'proj:diy' }, { id: 'task:t-001' }];
    const known = (candidate: NavAddress): boolean => chats.some((chat) => chat.id === candidate.id);
    const fallback = chatAddressOf(chats[0]!);

    it('1. 内存里合法 → 保持（改名 / 改状态触发的 refresh 不该动位置）', () => {
        expect(
            pickAddress({
                current: addressOf('chat', 'task:t-001'),
                fromUrl: addressOf('chat', 'proj:diy'),
                known,
                fallback,
            }),
        ).toEqual(addressOf('chat', 'task:t-001'));
    });

    it('2. 内存空（首屏）→ 用地址栏里的', () => {
        expect(
            pickAddress({ current: addressOf('chat', ''), fromUrl: addressOf('chat', 'task:t-001'), known, fallback }),
        ).toEqual(addressOf('chat', 'task:t-001'));
    });

    it('1b. 内存里合法 → 返回**同一个对象**（引用不抖）', () => {
        // 侧栏每一行用 `useAddress()` 判断自己是不是当前那一行，快照就是这个对象：
        // 同值换新对象 = 每次 refresh 整张表白重渲一遍。引用稳定是这个 hook 的前提。
        const current = addressOf('chat', 'task:t-001');
        expect(pickAddress({ current, fromUrl: chatAddressOf(chats[0]!), known, fallback })).toBe(current);
    });

    it('2b. 地址栏里的房间已经没了 → 落到 fallback', () => {
        expect(
            pickAddress({
                current: addressOf('chat', ''),
                fromUrl: addressOf('chat', 'task:deleted'),
                known,
                fallback,
            }),
        ).toEqual(fallback);
    });

    it('3. 两边都没有 → fallback；一个房间都没有时 fallback 是空地址', () => {
        expect(pickAddress({ current: addressOf('chat', ''), known, fallback })).toEqual(fallback);
        const empty = addressOf(DEFAULT_PAGE, '');
        expect(pickAddress({ current: empty, known, fallback: empty })).toEqual(empty);
    });
});

describe('批 11 / u43：Work 页地址 /work/<id> 与旧地址归一', () => {
    it('entityAddressOf(task) → /work/<id>（Work 不再是 /task 或 /chat 页）', () => {
        expect(entityAddressOf({ id: 'work-1', type: 'task' })).toEqual({ page: 'work', id: 'work-1' });
        expect(formatAddress(workAddressOf('work-1'))).toBe('/work/work-1');
        expect(parseAddress('/work/work-1')).toEqual({ page: 'work', id: 'work-1' });
        expect(knownPage('work')).toBe(true);
    });

    it('resolveLegacyWorkAddress：/chat/<workId> 与 /task/<workId> → /work/<workId>；别的地址不动', () => {
        const ids = ['work-1', 'work-2'];
        expect(resolveLegacyWorkAddress(addressOf('chat', 'work-1'), ids)).toEqual(addressOf('work', 'work-1'));
        expect(resolveLegacyWorkAddress(addressOf('task', 'work-2'), ids)).toEqual(addressOf('work', 'work-2'));
        // 项目房 / 未知 id 原样
        expect(resolveLegacyWorkAddress(addressOf('chat', 'proj:diy'), ids)).toEqual(addressOf('chat', 'proj:diy'));
        expect(resolveLegacyWorkAddress(addressOf('project', 'diy'), ids)).toEqual(addressOf('project', 'diy'));
    });
});
