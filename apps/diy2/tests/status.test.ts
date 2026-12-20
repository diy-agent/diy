// 「所有房间」这一页的**可寻址性**（##43，2026-11-29）。
//
// 为什么单测这条：它的验收标准不是"长得好看"，而是用户那句话 ——
// 「ChatStatusTable 做成 page」。page 的判据（docs/standards/design.md §6.5）里第一条就是
// **贴得出去、刷新得回来**，而这在代码里等价于：地址能 format 成字符串、再 parse 回来
// 还是同一个地址。这条链断了，`/status/all` 就会被判成坏地址、静默落回第一个房间。
//
// 第二条钉的是「注册过」：`registerPage` 是模块级副作用，忘了引这份常量就会掉回房间页。

import { describe, expect, it } from 'vitest';

import { formatAddress, parseAddress } from '@diy-agent/entity-chat';

import { STATUS_ADDRESS, STATUS_PAGE, statusAddressOf } from '../src/workbench/status';

describe('「所有房间」页的地址', () => {
    it('format 出去是人能贴的 /status/all', () => {
        expect(formatAddress(STATUS_ADDRESS)).toBe('/status/all');
    });

    it('parse 回来还是同一个地址（刷新 / 贴链接都靠这条）', () => {
        expect(parseAddress('/status/all')).toEqual(STATUS_ADDRESS);
    });

    it('页类型就是地址第一段', () => {
        expect(STATUS_ADDRESS.page).toBe(STATUS_PAGE);
        expect(statusAddressOf('all')).toEqual(STATUS_ADDRESS);
    });
});
