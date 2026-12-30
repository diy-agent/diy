// cost-page.test.ts —— 「花费分析」页（#272：弹窗 → 普通 page）的地址约定。
//
// 与 settings.test.ts / status.test.ts 同一套判据：可寻址、可刷新（format → parse 回来是同一地址）、
// 页类型注册过（registerPage 是 cost.ts 的模块级副作用）。

import { formatAddress, knownPage, parseAddress, sameAddress } from '@diy-agent/entity-chat';
import { describe, expect, it } from 'vitest';

import { COST_ADDRESS, COST_PAGE, costAddressOf, costStateOf } from '../src/workbench/cost';

describe('花费分析页地址（#272）', () => {
    it('页类型已注册（注册是 cost.ts 的模块级副作用）', () => {
        expect(knownPage(COST_PAGE)).toBe(true);
    });

    it('三类地址：/cost/all · /cost/global · /cost/chat/<chatId>', () => {
        expect(formatAddress(costAddressOf({ scope: 'all', chatId: '' }))).toBe('/cost/all');
        expect(formatAddress(costAddressOf({ scope: 'global', chatId: '' }))).toBe('/cost/global');
        expect(formatAddress(costAddressOf({ scope: 'chat', chatId: 'c1' }))).toBe('/cost/chat/c1');
        expect(formatAddress(COST_ADDRESS)).toBe('/cost/all');
    });

    it('parse 回来是同一位置（刷新 / 贴链接都靠这条）', () => {
        expect(sameAddress(parseAddress('/cost/all'), costAddressOf({ scope: 'all', chatId: '' }))).toBe(true);
        expect(sameAddress(parseAddress('/cost/global'), costAddressOf({ scope: 'global', chatId: '' }))).toBe(true);
        expect(sameAddress(parseAddress('/cost/chat/c1'), costAddressOf({ scope: 'chat', chatId: 'c1' }))).toBe(true);
    });

    it('地址 id → 状态：chat:<chatId> / global / all；认不得的落回 all', () => {
        expect(costStateOf('all')).toEqual({ scope: 'all', chatId: '' });
        expect(costStateOf('global')).toEqual({ scope: 'global', chatId: '' });
        expect(costStateOf('chat:c1')).toEqual({ scope: 'chat', chatId: 'c1' });
        expect(costStateOf('chat:')).toEqual({ scope: 'all', chatId: '' });
        expect(costStateOf('随便写的')).toEqual({ scope: 'all', chatId: '' });
    });

    it('chat 档缺 chatId 时地址退回 /cost/all（不产生坏地址）', () => {
        expect(formatAddress(costAddressOf({ scope: 'chat', chatId: '' }))).toBe('/cost/all');
    });
});
