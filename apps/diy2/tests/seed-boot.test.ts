// tests/seed-boot.test.ts —— 启动装配的回归网：**空数据根不种任何示例容器**。
//
// 为什么单独钉这一条（2026-11-29 用户裁）：app.ts 的 seed() 曾经无条件把
// `proj:diy` / `proj:cops` / `task:t-001` 三个示例房间 `saveRoom` 回去 —— 用户删掉的
// 示例重启就复活，注释却写着「只在全新数据根里建」。示例数据现在住 `./sha.sh seed`
// （`server/sample-rooms.ts`，只被那个脚本与 rpc.test 的 fixture 引用）。
//
// 这个测试守的就是「别再悄悄种回来」：起一个空数据根，装配完库里的房间必须为空。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '@diy-agent/entity-runtime';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDiy2App } from '../server/app';
import { resolveConfig } from '../server/config';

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
            expect(store.listRooms()).toEqual([]);
            // 角色是「开箱可用」而不是示例数据：新库给 project / task 各一份默认人格
            expect(
                store
                    .listBotProfiles()
                    .map((role) => role.type)
                    .sort(),
            ).toEqual(['project', 'project', 'task']);
        } finally {
            store.db.close();
        }
    });
});
