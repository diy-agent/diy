// tests/os/shell-detect.test.ts
// 🎯 shell 能力探测（2026-12-27 从 @diy-agent/tools 搬到 os）：平台事实只在 os 策略层。
// 单测注入 platform / env / exists，不真读本机。

import { describe, expect, it } from 'vitest';

import { detectPreferredShell, detectShells } from '../src/index.js';

describe('detectShells（注入平台，不读本机）', () => {
    it('POSIX：DIY_SHELL 覆盖 → /bin/bash', () => {
        expect(detectShells({ platform: 'darwin', env: {} })[0]?.file).toBe('/bin/bash');
        expect(detectShells({ platform: 'linux', env: { DIY_SHELL: '/usr/bin/bash' } })[0]?.file).toBe(
            '/usr/bin/bash',
        );
        expect(detectShells({ platform: 'darwin', env: {} })[0]?.kind).toBe('bash');
    });

    it('Windows：DIY_SHELL 指到存在的 pwsh → pwsh 能力', () => {
        const specs = detectShells({
            platform: 'win32',
            env: { DIY_SHELL: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' },
            exists: (p) => p === 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        });
        expect(specs).toHaveLength(1);
        expect(specs[0]?.kind).toBe('pwsh');
        expect(specs[0]?.file).toBe('C:\\Program Files\\PowerShell\\7\\pwsh.exe');
    });

    it('Windows：候选都不在 → 空数组；detectPreferredShell 给 missing 哨兵', () => {
        const deps = { platform: 'win32' as const, env: {}, exists: () => false };
        expect(detectShells(deps)).toEqual([]);
        expect(detectPreferredShell(deps)).toMatchObject({ kind: 'bash', missing: true });
    });
});
