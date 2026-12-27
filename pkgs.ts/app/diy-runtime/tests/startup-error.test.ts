// startup-error.test.ts —— 服务端拒绝启动时落盘给壳 / 人看的可读错误文件。

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { clearStartupError, readStartupError, startupErrorPath, writeStartupError } from '../src/startup-error';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'diy-startup-error-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('startup-error', () => {
    it('写 / 读 / 清（含 detail 与时刻）', () => {
        const home = tmp();
        expect(readStartupError(home)).toBeNull();

        const path = startupErrorPath(home);
        expect(path).toBe(join(home, 'runtime', 'startup-error.json'));
        writeStartupError(home, {
            code: 'db-newer-than-content',
            message: '数据库比当前内容版本新：拒绝启动',
            detail: { unknown: ['999-future'] },
        });
        expect(existsSync(path)).toBe(true);
        const got = readStartupError(home);
        expect(got?.code).toBe('db-newer-than-content');
        expect(got?.message).toContain('拒绝启动');
        expect(got?.detail).toEqual({ unknown: ['999-future'] });
        // 本地时区 + 偏移（localISOString），不是 UTC Z
        expect(got?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{4}$/);

        clearStartupError(home);
        expect(existsSync(path)).toBe(false);
        expect(readStartupError(home)).toBeNull();
    });

    it('文件坏了 / 缺字段 → 返回 null（不炸）', () => {
        const home = tmp();
        writeStartupError(home, { code: 'x', message: 'm' });
        writeFileSync(startupErrorPath(home), '{bad json', 'utf8');
        expect(readStartupError(home)).toBeNull();
        writeFileSync(startupErrorPath(home), JSON.stringify({ code: 1 }), 'utf8');
        expect(readStartupError(home)).toBeNull();
    });
});
