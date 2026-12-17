// open-dir.test.ts —— 「打开所在目录」的宿主实现（u69）：平台差异收口在 apps/diy2 宿主层。
//
// 判据：macOS `open` / Windows `explorer.exe` / 其它 `xdg-open`；不存在的路径给原因、不抛；
// core / UI 包不出现 node:os（这条由 check 护栏 + 架构约束守，这里只锁映射）。
import { describe, expect, it } from 'vitest';

import { openDirCommandOf, openDirectoryOf } from '../server/open-dir';

describe('openDirCommandOf：macOS / Windows / Linux', () => {
    it('macOS → open <dir>', () => {
        expect(openDirCommandOf('darwin', '/Users/x/.agents/skills/demo')).toEqual({
            command: 'open',
            args: ['/Users/x/.agents/skills/demo'],
        });
    });
    it('Windows → explorer.exe <dir>', () => {
        expect(openDirCommandOf('win32', 'C:\\Users\\x\\.agents\\skills\\demo')).toEqual({
            command: 'explorer.exe',
            args: ['C:\\Users\\x\\.agents\\skills\\demo'],
        });
    });
    it('其它 → xdg-open <dir>', () => {
        expect(openDirCommandOf('linux', '/home/x/.agents/skills/demo')).toEqual({
            command: 'xdg-open',
            args: ['/home/x/.agents/skills/demo'],
        });
    });
});

describe('openDirectoryOf：入参校验（不真起进程）', () => {
    it('空路径 / 不存在路径 → ok=false 带原因，不抛', async () => {
        expect(await openDirectoryOf('   ')).toEqual({ ok: false, reason: '路径为空' });
        const missing = await openDirectoryOf('/definitely/not/exists/skill/SKILL.md');
        expect(missing.ok).toBe(false);
        expect(missing.reason).toContain('路径不存在或读不了');
    });
});
