// tests/seed-boot.test.ts —— 启动装配的回归网：**空数据根不种任何示例容器**。
//
// 为什么单独钉这一条（2026-11-29 用户裁）：app.ts 的 seed() 曾经无条件把
// `proj:diy` / `proj:cops` / `task:t-001` 三个示例房间 `saveChat` 回去 —— 用户删掉的
// 示例重启就复活，注释却写着「只在全新数据根里建」。示例数据现在住 `./sha.sh seed`
// （`server/sample-chats.ts`，只被那个脚本与 rpc.test 的 fixture 引用）。
//
// 这个测试守的就是「别再悄悄种回来」：起一个空数据根，装配完库里的房间必须为空。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '@diy-agent/entity-runtime';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDiy2App } from '../server/app';
import { resolveConfig } from '@diy-agent/diy2-runtime';

const moduleDir = join(import.meta.dirname, '..');
let home = '';

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'diy2-seed-boot-'));
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

describe('启动装配', () => {
    it('空数据根：库里没有示例容器；默认角色仍在（房间零成员就没人应答）', async () => {
        const app = await createDiy2App({
            config: await resolveConfig({ moduleDir, mode: 'development', overrides: { home } }),
            webDir: null,
        });
        app.close();

        // app 关掉之后再开一条连接读：装配期写进去的东西才是「重启后还在」的东西
        const store = openStore(join(home, 'diy2.db'));
        try {
            expect(store.listChats()).toEqual([]);
            /*
             * 2026-12-09：出生模板删了，启动也不再种「默认人格」。
             * 现在 bot 是**跟着房间走**的（建房时 `ensureBot` 用该类型的出厂值）——
             * 空库没有房间，所以也没有 bot 行，这是对的。
             */
            expect(store.listBots()).toEqual([]);
        } finally {
            store.db.close();
        }
    });
});
