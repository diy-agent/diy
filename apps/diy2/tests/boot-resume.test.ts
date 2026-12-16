// boot-resume.test.ts —— 启动续跑必须认领「未激活房间」里没跑完的投递（#119，2026-12-16）。
//
// 事故：#108 的 bot 在回合里反复 `diy2 web --restart` 重启 prod（11:23–11:40 七次），
// 每次 SIGTERM 都把在跑的轮掐掉；而 2026-12-08 懒建之后 `resume()` 里的 `recoverAll(bots)`
// 遍历的 `bots` Map 启动那一刻是**空的** → 被掐断的投递（pending / working）一条也没被续跑，
// 页面看着就是「执行一会啥也没提示就停了」。
//
// 这一条守的是根因：库里有未完结投递的房间（哪怕从没被打开过）一定会被 `app.resume()` 认领。
// 判据用一条**无需模型的**投递：`botId` 对不上任何成员 → recover 循环当场把它落 `cancelled`
// （不发 LLM 请求）。修之前它一直停在 `pending`。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '@diy-agent/entity-runtime';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDiy2App, type Diy2App } from '../server/app';
import { resolveConfig } from '../server/config';
import { seedSampleChats } from '../server/sample-chats';

const moduleDir = join(import.meta.dirname, '..');
let home = '';
let app: Diy2App | undefined;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'diy2-boot-resume-'));
});

afterEach(() => {
    app?.close();
    app = undefined;
    rmSync(home, { recursive: true, force: true });
});

describe('启动续跑认领未激活房间（#119）', () => {
    // 建库要跑 53 条迁移 + prune/sweep，全量并发跑时 >5s（同 recovery.test 那批的开销）→ 显式给 30s
    it('库里有 pending 投递的房间（从没打开过）：app.resume() 会处理它，不再停在 pending', async () => {
        const fixture = openStore(join(home, 'diy2.db'));
        seedSampleChats(fixture);
        fixture.setDelivery({
            chatId: 'task:t-001',
            messageId: 'm-pending',
            botId: 'b-unknown',
            state: 'pending',
        });
        fixture.db.close();

        app = await createDiy2App({
            config: await resolveConfig({ moduleDir, mode: 'development', overrides: { home, resume: 'off' } }),
            webDir: null,
        });
        await app.resume();

        const db = openStore(join(home, 'diy2.db'));
        try {
            const delivery = db.listDeliveries('task:t-001').find((d) => d.messageId === 'm-pending');
            expect(delivery).toBeDefined();
            expect(delivery?.state).not.toBe('pending');
        } finally {
            db.db.close();
        }
    }, 30_000);
});
