// ops.test.ts —— `diy2 ops health` 的本机侧线索（2026-12-12 事故）。
//
// 那次的真凶不在 diy2 里：是 launchd 上一个 `launchctl submit -l diy2-restart-once`。
// `ops health` 只读地把 label 列出来（附拆法），但不替人动手 —— 那里也可能有人真在用它做守护。
//
// 验收：只认 services 段的 `pid status label` 行；只挑带 diy2 的；其它一概不误报。

import { describe, expect, it } from 'vitest';

import { suspectsFromLaunchctl } from '../src/cli/ops';

const SAMPLE = `gui/503 = {
	active count = 331
	services = {
		       0      0 	com.apple.foo
		   54434      0 	diy2-restart-once
		       -      0 	com.diy2.lab
		   76532      - 	diy2-verify-test
		       0    M D 	com.apple.appsleep
		       0      0 	com.google.GoogleUpdater.wake
	}
	unmanaged processes = {
		0x9546f    M   A 	com.diy2.helper
		0x72703    U   A 	cs (Apple)_OpenStep
	}
	path = (submitted by launchctl.27880)
}`;

describe('suspectsFromLaunchctl', () => {
    it('只列出 label 里带 diy2 的 job（含已退出的）', () => {
        expect(suspectsFromLaunchctl(SAMPLE)).toEqual([
            'com.diy2.helper',
            'com.diy2.lab',
            'diy2-restart-once',
            'diy2-verify-test',
        ]);
    });

    it('普通行 / 空行 / 无 services 段都不误报', () => {
        expect(suspectsFromLaunchctl('')).toEqual([]);
        expect(suspectsFromLaunchctl('gui/503 = {\n  active count = 331\n}')).toEqual([]);
        expect(suspectsFromLaunchctl('  path = (submitted by launchctl.27880)')).toEqual([]);
    });
});
