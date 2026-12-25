// version.test.ts —— app 构建身份的口径（2026-12-20 用户裁：开发构建每次可区分；2026-12-24 与 diy.release 统一版本规范）：
//   · base = package.json 的 version（合法 semver；带 prerelease/build metadata 如 changesets pre 模式的
//     `0.0.5-next.0` 时取核心三段 X.Y.Z 拼 dev 后缀）
//   · 构建身份 version = `<base 核心三段>-dev.<stamp>.<commit>[.dirty]`（stamp=UTC YYYYMMDDHHmm，commit=git 短 sha）
//   · commit / dirty / stamp 都可 env 覆盖；读不到 / 非法 → 抛错（不兜底）
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
    appVersionOf,
    buildCommitOf,
    buildDirtyOf,
    buildIdentityOf,
    buildStampOf,
    formatDevVersion,
    readPackageVersion,
} from '../src/version';

const dirs: string[] = [];
function tmp(manifest?: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'diy2-version-'));
    dirs.push(dir);
    if (manifest !== undefined) writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
    return dir;
}

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('base 版本（package.json version）', () => {
    it('读 package.json 的 version；semver（含 prerelease / build metadata）都接受', async () => {
        expect(await readPackageVersion(tmp({ name: '@diy-agent/app-diy2', version: '0.0.1' }))).toBe('0.0.1');
        expect(await readPackageVersion(tmp({ version: '1.2.3-rc.1' }))).toBe('1.2.3-rc.1');
        expect(await readPackageVersion(tmp({ version: '1.2.3+abc1234' }))).toBe('1.2.3+abc1234');
    });

    it('不是合法 semver → 抛错（不兜底 dev）', async () => {
        for (const bad of ['dev', '', 'v1.0.0', '1.0', '0.0.1+78b2650x?', '01.2.3', 'latest']) {
            await expect(readPackageVersion(tmp({ version: bad }))).rejects.toThrow(/不是合法 semver/);
        }
    });

    it('package.json 缺失 / 无 version → 抛错', async () => {
        await expect(readPackageVersion(tmp())).rejects.toThrow(/读不到 app 版本/);
        await expect(readPackageVersion(tmp({ name: 'x' }))).rejects.toThrow(/不是合法 semver/);
    });
});

describe('构建身份 version（<base 核心三段>-dev.<stamp>.<commit>[.dirty]）', () => {
    it('拼成合法 semver prerelease；dirty 加 .dirty 段', () => {
        expect(formatDevVersion({ base: '0.0.1', commit: '696fecb', stamp: '202612200705', dirty: false })).toBe(
            '0.0.1-dev.202612200705.696fecb',
        );
        expect(formatDevVersion({ base: '0.0.1', commit: '696fecb', stamp: '202612200705', dirty: true })).toBe(
            '0.0.1-dev.202612200705.696fecb.dirty',
        );
    });

    it('base 带 prerelease / build metadata（changesets pre 模式）→ 只取核心三段', () => {
        // `changeset pre enter next` + `release version` 会把 package.json 写成 `0.0.5-next.0` ——
        // 不取核心三段的话 next 候选期间构建全挂
        for (const [base, core] of [
            ['1.2.3-rc.1', '1.2.3'],
            ['0.0.5-next.0', '0.0.5'],
            ['1.2.3+sha', '1.2.3'],
        ]) {
            expect(formatDevVersion({ base, commit: '696fecb', stamp: '202612200705', dirty: false })).toBe(
                `${core}-dev.202612200705.696fecb`,
            );
        }
    });

    it('base 不是合法 semver → 抛错', () => {
        for (const base of ['v1.2.3', '1.0', '', 'latest']) {
            expect(() => formatDevVersion({ base, commit: '696fecb', stamp: '202612200705', dirty: false })).toThrow(
                /base 版本非法/,
            );
        }
    });

    it('stamp / commit 非法 → 抛错', () => {
        expect(() => formatDevVersion({ base: '0.0.1', commit: '696fecb', stamp: '2026122007', dirty: false })).toThrow(
            /build stamp 非法/,
        );
        expect(() => formatDevVersion({ base: '0.0.1', commit: 'XYZ', stamp: '202612200705', dirty: false })).toThrow(
            /build commit 非法/,
        );
    });
});

describe('build stamp / dirty / commit（可 env 覆盖，取不到即抛错）', () => {
    it('stamp：env 覆盖；否则 now 的 UTC YYYYMMDDHHmm', () => {
        expect(buildStampOf({ DIY2_BUILD_STAMP: '202612200705' }, new Date('2030-01-01T00:00:00Z'))).toBe('202612200705');
        expect(buildStampOf({}, new Date('2026-12-20T07:05:12.345Z'))).toBe('202612200705');
        expect(() => buildStampOf({ DIY2_BUILD_STAMP: '2026-12-20' })).toThrow(/build stamp 非法/);
    });

    it('dirty：env true/false/1/0 解析；否则看 git status；非 git 目录 → 抛错', async () => {
        expect(await buildDirtyOf('/nope', { DIY2_BUILD_DIRTY: 'true' })).toBe(true);
        expect(await buildDirtyOf('/nope', { DIY2_BUILD_DIRTY: '1' })).toBe(true);
        expect(await buildDirtyOf('/nope', { DIY2_BUILD_DIRTY: 'false' })).toBe(false);
        expect(await buildDirtyOf('/nope', { DIY2_BUILD_DIRTY: '0' })).toBe(false);
        await expect(buildDirtyOf('/nope', { DIY2_BUILD_DIRTY: 'yes' })).rejects.toThrow(/build dirty 标记非法/);
        await expect(buildDirtyOf(tmp(), {})).rejects.toThrow(/取不到工作区状态/);
    });

    it('DIY2_BUILD_COMMIT 覆盖；只收 7~40 位小写 hex', async () => {
        expect(await buildCommitOf('/nope', { DIY2_BUILD_COMMIT: 'abc1234' })).toBe('abc1234');
        await expect(buildCommitOf('/nope', { DIY2_BUILD_COMMIT: 'ABC1234' })).rejects.toThrow(/build commit 非法/);
        await expect(buildCommitOf('/nope', { DIY2_BUILD_COMMIT: 'short' })).rejects.toThrow(/build commit 非法/);
    });

    it('无 env 时取 git 短 commit；不在 git 仓 → 抛错（不兜底）', async () => {
        expect(await buildCommitOf(process.cwd(), {})).toMatch(/^[0-9a-f]{7,40}$/);
        await expect(buildCommitOf(tmp(), {})).rejects.toThrow(/取不到 build commit/);
    });
});

describe('buildIdentityOf / appVersionOf（无构建注入时现算）', () => {
    const env = {
        DIY2_BUILD_COMMIT: 'abc1234',
        DIY2_BUILD_DIRTY: 'false',
        DIY2_BUILD_STAMP: '202612200705',
    };

    it('base + commit + stamp + dirty → 构建版 version / commit / stamp', async () => {
        const root = tmp({ name: '@diy-agent/app-diy2', version: '0.0.1' });
        expect(await buildIdentityOf(root, env, new Date('2030-01-01T00:00:00Z'))).toEqual({
            version: '0.0.1-dev.202612200705.abc1234',
            commit: 'abc1234',
            dirty: false,
            stamp: '202612200705',
        });
        expect(await appVersionOf(root, env)).toBe('0.0.1-dev.202612200705.abc1234');
        expect(await appVersionOf(root, { ...env, DIY2_BUILD_DIRTY: 'true' })).toBe(
            '0.0.1-dev.202612200705.abc1234.dirty',
        );
    });

    it('缺 package.json / 非 git 且无 env → 抛错', async () => {
        await expect(appVersionOf(tmp(), env)).rejects.toThrow(/读不到 app 版本/);
        await expect(buildIdentityOf(tmp({ version: '0.0.1' }), {})).rejects.toThrow(/取不到 build commit/);
    });

    it('base 带 prerelease（changesets pre 模式）→ 取核心三段拼 dev 版', async () => {
        expect(await buildIdentityOf(tmp({ version: '0.0.5-next.0' }), env)).toEqual({
            version: '0.0.5-dev.202612200705.abc1234',
            commit: 'abc1234',
            dirty: false,
            stamp: '202612200705',
        });
    });
});
