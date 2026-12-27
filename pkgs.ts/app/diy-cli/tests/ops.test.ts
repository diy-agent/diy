// ops.test.ts —— `diy ops health` 的本机侧线索（2026-12-12 事故）。
//
// 那次的真凶不在 diy 里：是 launchd 上一个 `launchctl submit -l diy-restart-once`。
// `ops health` 只读地把 label 列出来（附拆法），但不替人动手 —— 那里也可能有人真在用它做守护。
//
// 验收：只认 services 段的 `pid status label` 行；只挑带 diy 的；其它一概不误报。

import { describe, expect, it } from 'vitest';

import { suspectsFromLaunchctl } from '../src/ops';

const SAMPLE = `gui/503 = {
	active count = 331
	services = {
		       0      0 	com.apple.foo
		   54434      0 	diy-restart-once
		       -      0 	com.diy.lab
		   76532      - 	diy-verify-test
		       0    M D 	com.apple.appsleep
		       0      0 	com.google.GoogleUpdater.wake
	}
	unmanaged processes = {
		0x9546f    M   A 	com.diy.helper
		0x72703    U   A 	cs (Apple)_OpenStep
	}
	path = (submitted by launchctl.27880)
}`;

describe('suspectsFromLaunchctl', () => {
    it('只列出 label 里带 diy 的 job（含已退出的）', () => {
        expect(suspectsFromLaunchctl(SAMPLE)).toEqual([
            'com.diy.helper',
            'com.diy.lab',
            'diy-restart-once',
            'diy-verify-test',
        ]);
    });

    it('普通行 / 空行 / 无 services 段都不误报', () => {
        expect(suspectsFromLaunchctl('')).toEqual([]);
        expect(suspectsFromLaunchctl('gui/503 = {\n  active count = 331\n}')).toEqual([]);
        expect(suspectsFromLaunchctl('  path = (submitted by launchctl.27880)')).toEqual([]);
    });
});
