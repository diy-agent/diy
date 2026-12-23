// `diy migrate-home` handler 的单测：判据 / 冲突 / dry-run / 真迁 / agent 守卫。
// 判据与迁移本身（真文件系统）在 @diy-agent/diy2-runtime 的 home-migrate.test.ts 里测；
// 这里只钉 command 层的编排（deps 注入，不碰真实 ~/.diy2 / 不杀真进程）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { HomeMigrationState, HomeMigrateResult } from '@diy-agent/diy2-runtime';
import { instanceHandlers } from '../src/instance';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'diy2-cli-migrate-'));
    dirs.push(dir);
    return dir;
}
// 测试进程自己可能是 agent 托管起的（DIY_AGENT_HOSTED=1）：除了专门测守卫的那条，先清掉
let savedHosted: string | undefined;
beforeEach(() => {
    savedHosted = process.env['DIY_AGENT_HOSTED'];
    delete process.env['DIY_AGENT_HOSTED'];
});
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    if (savedHosted === undefined) delete process.env['DIY_AGENT_HOSTED'];
    else process.env['DIY_AGENT_HOSTED'] = savedHosted;
});

const TARGET = '/fake/.diy';
const LEGACY = '/fake/.diy2';

function handlersWith(opts: {
    state: HomeMigrationState;
    migrate?: () => Promise<HomeMigrateResult>;
    registry?: string;
}) {
    let migrated = 0;
    const hs = instanceHandlers({
        dir: opts.registry ?? join(tmp(), 'apps'), // 空注册表：一个进程都不停
        classifyHomeMigration: async () => opts.state,
        migrateHome: async () => {
            migrated += 1;
            if (opts.migrate !== undefined) return opts.migrate();
            return {
                legacy: LEGACY,
                target: TARGET,
                moved: ['diy2.db', 'app.port'],
                archived: `${LEGACY}/migration/old-diy`,
                linked: true,
            };
        },
    });
    return { run: hs.instance['migrate-home'], migrated: () => migrated };
}

describe('diy migrate-home', () => {
    it('判据 none → status none，不调迁移', async () => {
        const { run, migrated } = handlersWith({ state: { kind: 'none', legacy: LEGACY, target: TARGET } });
        const out = await run({ input: {} });
        expect(out.status).toBe('none');
        expect(out.moved).toEqual([]);
        expect(migrated()).toBe(0);
    });

    it('两家都有 diy2.db（conflict）→ 抛错（不猜），带 code', async () => {
        const { run, migrated } = handlersWith({
            state: { kind: 'conflict', legacy: LEGACY, target: TARGET },
        });
        await expect(run({ input: {} })).rejects.toThrow(/都有 diy2\.db/);
        expect(migrated()).toBe(0);
    });

    it('--dry-run → status ready，不动手', async () => {
        const { run, migrated } = handlersWith({
            state: { kind: 'ready', legacy: LEGACY, target: TARGET },
        });
        const out = await run({ input: { 'dry-run': true } });
        expect(out.status).toBe('ready');
        expect(out.stopped).toEqual([]);
        expect(migrated()).toBe(0);
    });

    it('ready → 真迁并按结果返回（legacy/target/moved/archived/linked）', async () => {
        const { run, migrated } = handlersWith({
            state: { kind: 'ready', legacy: LEGACY, target: TARGET },
        });
        const out = await run({ input: {} });
        expect(out.status).toBe('migrated');
        expect(out.moved).toEqual(['diy2.db', 'app.port']);
        expect(out.archived).toBe(`${LEGACY}/migration/old-diy`);
        expect(out.linked).toBe(true);
        expect(migrated()).toBe(1);
    });

    it('agent 托管（DIY_AGENT_HOSTED=1）调 migrate-home → 拒（会停生产实例 / 搬生产数据根）', async () => {
        const { run, migrated } = handlersWith({
            state: { kind: 'ready', legacy: LEGACY, target: TARGET },
        });
        process.env['DIY_AGENT_HOSTED'] = '1';
        await expect(run({ input: {} })).rejects.toThrow(/禁止 agent/);
        expect(migrated()).toBe(0);
        // 但 --dry-run 只读（不杀进程、不动文件）：托管 agent 也能看计划
        const plan = await run({ input: { 'dry-run': true } });
        expect(plan.status).toBe('ready');
        expect(migrated()).toBe(0);
    });
});
