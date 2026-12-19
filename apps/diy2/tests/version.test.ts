// version.test.ts —— app 版本 / 构建标识的口径（2026-12-19 用户裁）：
//   · version = package.json 的 version（唯一真源，合法 semver）；读不到 / 非法 → 抛错（不兜底 dev）
//   · commit 是单独的构建标识（env → git），不混进 version；取不到 / 非法 → 抛错
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { appVersionOf, buildCommitOf, readPackageVersion } from '../server/version';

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

describe('app 版本（package.json version 唯一真源）', () => {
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

    it('appVersionOf 无构建注入时读同一份 package.json', async () => {
        expect(await appVersionOf(tmp({ version: '2.0.0' }))).toBe('2.0.0');
        await expect(appVersionOf(tmp())).rejects.toThrow(/读不到 app 版本/);
    });
});

describe('build commit（单独的构建标识）', () => {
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
