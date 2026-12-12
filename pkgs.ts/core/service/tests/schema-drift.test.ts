// tests/schema-drift.test.ts —— 「状态行只有一份形状」的机器判据（##71 遗留）。
//
// 背景：设置页（`diy2.services.*`）与 CLI（`diy2 service list`）都要这行状态，
// 之前各写一份 zod —— 一边加字段、另一边没加时**什么都绿**，只有界面上少一列才被发现。
// 现在形状只在 `@diy-agent/protocol` 定义一份；这个文件把它与本包的 `ServiceStatus` 钉在一起。
//
// 判据为什么这么写：`ServiceStatusSchema.parse(x)` 会**丢掉 schema 里没有的字段** ——
// 所以「接口有、schema 没有」时 parse 的结果与原对象不等；而「schema 有、接口没有」时，
// 下面这份字面量（按接口类型检查）根本写不出来。两个方向都当场红。

import { describe, expect, it } from 'vitest';

import { ServiceStatusSchema } from '@diy-agent/protocol';

import type { ServiceStatus } from '../src/index.js';

describe('状态行形状（schema ↔ ServiceStatus）', () => {
    it('一份完整的 status 过一遍 schema 后一个字不差', () => {
        const full: ServiceStatus = {
            name: 'demo',
            state: 'running',
            desc: '拆包验证用的假服务',
            port: 18777,
            pid: 10006,
            owned: true,
            since: '2026-12-12T10:58:19.000+0800',
            message: null,
            logFile: '/tmp/demo/run/service.log',
            autoStart: true,
            stopWithApp: false,
            url: 'http://127.0.0.1:18777/',
            usage: '拆包验证用：打开地址看到 ok 就说明这个服务是活的',
            dsn: '',
        };
        // 深相等：schema 少了任何字段，parse 出来的对象就缺那一项
        expect(ServiceStatusSchema.parse(full)).toEqual(full);
    });

    it('null 可空字段不会被 schema 收紧成必填', () => {
        const stopped: ServiceStatus = {
            name: 'demo',
            state: 'stopped',
            desc: '',
            port: null,
            pid: null,
            owned: false,
            since: null,
            message: '上次是被人停的',
            logFile: '/tmp/demo/run/service.log',
            autoStart: false,
            stopWithApp: true,
            url: 'http://127.0.0.1:18777/',
            usage: '',
            dsn: 'http://k@127.0.0.1:8765/1',
        };
        expect(ServiceStatusSchema.parse(stopped)).toEqual(stopped);
    });
});
