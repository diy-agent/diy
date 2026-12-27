// open-dir.test.ts —— 「打开所在目录」的宿主实现（u69）。
//
// 平台命令映射在 `@diy-agent/os`（`os.openDirCommand`，单测在 os 包）；这里只锁入参校验。
import { describe, expect, it } from 'vitest';

import { openDirectoryOf } from '../src/open-dir';

describe('openDirectoryOf：入参校验（不真起进程）', () => {
    it('空路径 / 不存在路径 → ok=false 带原因，不抛', async () => {
        expect(await openDirectoryOf('   ')).toEqual({ ok: false, reason: '路径为空' });
        const missing = await openDirectoryOf('/definitely/not/exists/skill/SKILL.md');
        expect(missing.ok).toBe(false);
        expect(missing.reason).toContain('路径不存在或读不了');
    });
});
