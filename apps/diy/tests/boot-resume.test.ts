// boot-resume.test.ts —— 启动续跑只认「上次重启断掉的」，不是「库里所有挂着未完结投递的」（#119）。
//
// 两次事故串起来（都在 2026-12-16）：
//   ① #108 的 bot 反复 `diy web --restart` 重启 prod（11:23–11:40 七次），每次 SIGTERM 把在跑
//      的轮掐掉；2026-12-08 懒建之后 `resume()` 的 `recoverAll(bots)` 遍历的是空的 `bots` Map
//      → 一条也没续跑（任务页「执行一会啥也没提示就停了」）；
//   ② 修法第一版改成 `pendingByChat()`（全量未完结投递）→ 另一次重启（12:34）把 9 个**几天前
//      就停掉、投递行还挂着 `working`** 的会话全叫起来跑（如 `01a21533`）。
// 现在的判据与恢复清单同一份：`store.interruptedByChat(bootAt)` —— 只有「上次重启断掉的」。
//
// 判据用**无需模型的**投递：`botId` 对不上任何成员 → recover 循环当场把它落 `cancelled`
// （不发 LLM 请求）。历史脏行（`working` 但没有开着的轮）则**根本不该被认领**（状态原样）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '@diy-agent/entity-runtime';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDiyApp, type DiyApp } from '../server/app';
import { resolveConfig } from '@diy-agent/diy-runtime';
import { seedSampleChats } from '@diy-agent/diy-maintenance';

const moduleDir = join(import.meta.dirname, '..');
let home = '';
let app: DiyApp | undefined;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'diy-boot-resume-'));
});

afterEach(() => {
    app?.close();
    app = undefined;
    rmSync(home, { recursive: true, force: true });
});

describe('启动续跑只认「上次重启断掉的」（#119）', () => {
    // 建库要跑 53 条迁移 + prune/sweep，全量并发跑时 >5s（同 recovery.test 那批的开销）→ 显式给 30s
    it('上次重启断掉的（pending，早于本进程）会被认领处理；历史 stale working（没有开着的轮）不碰', async () => {
        const fixture = openStore(join(home, 'diy.db'));
        seedSampleChats(fixture);
        // 上次重启前就排着队的（updated_at < bootAt）→ 算「上次断掉的」，该被续跑
        // 批 11 / u43：Work 没有自己的房 —— 用 dir bot 房（proj:diy）验续跑
        fixture.setDelivery({
            chatId: 'proj:diy',
            messageId: 'm-interrupted',
            botId: 'b-unknown',
            state: 'pending',
        });
        // 几天前就停掉、投递行还挂 working —— 但没有任何「开着的轮」（像 01a21533 的 turns 都收尾了）
        fixture.setDelivery({
            chatId: 'proj:notes',
            messageId: 'm-stale',
            botId: 'b-old',
            state: 'working',
            turnId: 'turn-long-ended',
        });
        fixture.db.close();
        // interruptedByChat 的判据是 `updated_at < bootAt`（严格小于）：同毫秒写入会让它漏判
        await new Promise((resolve) => setTimeout(resolve, 15));

        app = await createDiyApp({
            config: await resolveConfig({ moduleDir, mode: 'development', overrides: { home, resume: 'off' } }),
            webDir: null,
        });
        await app.resume();

        const db = openStore(join(home, 'diy.db'));
        try {
            const interrupted = db.listDeliveries('proj:diy').find((d) => d.messageId === 'm-interrupted');
            expect(interrupted).toBeDefined();
            expect(interrupted?.state).not.toBe('pending');

            const stale = db.listDeliveries('proj:notes').find((d) => d.messageId === 'm-stale');
            expect(stale?.state).toBe('working');
        } finally {
            db.db.close();
        }
    }, 30_000);
});
