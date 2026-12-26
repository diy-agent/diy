// open-browser.test.ts —— 打开 URL 的命令拼装：有 sidecar 脚本走脚本，没脚本交给 os 策略给命令。
//
// 判据：给了脚本 → `bash <script> <url>`；没给 → 用注入的 opener（平台命令在 os 策略层，不在这里测）；
// 只有仓库里真有脚本才拿到脚本路径。
import { describe, expect, it } from 'vitest';

import { openBrowserCommandOf, sidecarScriptOf } from '../src/open-browser';

const fakeOpener = (target: string) => ({ command: 'fake-open', args: [target] });

describe('openBrowserCommandOf（脚本优先，其余交给 os 策略命令）', () => {
    it('有 sidecar 脚本 → bash 脚本', () => {
        expect(
            openBrowserCommandOf('http://127.0.0.1:50190', '/repo/scripts/open-on-sidecar.sh', fakeOpener),
        ).toEqual({
            command: 'bash',
            args: ['/repo/scripts/open-on-sidecar.sh', 'http://127.0.0.1:50190'],
        });
    });

    it('没有 sidecar 脚本 → 用 opener（缺省 = os.openUrlCommand，平台差异在 os 策略层）', () => {
        expect(openBrowserCommandOf('http://127.0.0.1:50190', null, fakeOpener)).toEqual({
            command: 'fake-open',
            args: ['http://127.0.0.1:50190'],
        });
    });
});

describe('sidecarScriptOf：只有仓库里才有脚本', () => {
    it('没有 repoRoot / 路径不存在 → null', () => {
        expect(sidecarScriptOf(null)).toBeNull();
        expect(sidecarScriptOf('/definitely/not/exists')).toBeNull();
    });
});
