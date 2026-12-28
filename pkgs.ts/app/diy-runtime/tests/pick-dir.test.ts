// pick-dir.test.ts —— 系统目录选择器（u70）：选择 / 取消 / 失败 / 不支持（注入 runner，不真弹框）。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { pickDirectoryOf } from '../src/pick-dir';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('pickDirectoryOf', () => {
    it('选中目录 → 返回 dir（校验它确实是目录）', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'pick-dir-'));
        dirs.push(dir);
        const result = await pickDirectoryOf('选目录', {
            command: { command: 'fake', args: [] },
            run: async () => ({ stdout: `${dir}\n` }),
        });
        expect(result).toEqual({ dir });
    });

    it('用户取消（stdout 空）→ cancelled', async () => {
        const result = await pickDirectoryOf('选目录', {
            command: { command: 'fake', args: [] },
            run: async () => ({ stdout: '' }),
        });
        expect(result).toEqual({ dir: null, reason: 'cancelled' });
    });

    it('命令失败 → 返回原因；不是目录 → 拒绝', async () => {
        const failed = await pickDirectoryOf('选目录', {
            command: { command: 'fake', args: [] },
            run: async () => ({ stdout: '', error: 'boom' }),
        });
        expect(failed).toEqual({ dir: null, reason: 'boom' });
        const notDir = await pickDirectoryOf('选目录', {
            command: { command: 'fake', args: [] },
            run: async () => ({ stdout: '/no/such/dir-xyz' }),
        });
        expect(notDir.dir).toBeNull();
        expect(notDir.reason).toContain('不存在');
    });

    it('平台没有选择器（command=null）→ unsupported', async () => {
        expect(await pickDirectoryOf('选目录', { command: null })).toEqual({ dir: null, reason: 'unsupported' });
    });
});
