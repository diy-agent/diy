// open-browser.test.ts —— 打开 URL 的平台映射：macOS 有 sidecar 脚本就走它、Windows / Linux 不碰。
//
// 判据：三平台命令正确；Windows 永远不会拿到 bash/osascript（不崩）；缺脚本时 macOS 退回 `open`。
import { describe, expect, it } from 'vitest';

import { openBrowserCommandOf, sidecarScriptOf } from '../src/cli/open-browser';

describe('openBrowserCommandOf：macOS / Windows / Linux', () => {
    it('macOS 有 sidecar 脚本 → bash 脚本', () => {
        expect(openBrowserCommandOf('darwin', 'http://127.0.0.1:50190', '/repo/scripts/open-on-sidecar.sh')).toEqual({
            command: 'bash',
            args: ['/repo/scripts/open-on-sidecar.sh', 'http://127.0.0.1:50190'],
        });
    });
    it('macOS 没有脚本（发布形态）→ open', () => {
        expect(openBrowserCommandOf('darwin', 'http://127.0.0.1:50190')).toEqual({
            command: 'open',
            args: ['http://127.0.0.1:50190'],
        });
    });
    it('Windows → cmd start（不碰 sidecar 脚本）', () => {
        expect(openBrowserCommandOf('win32', 'http://127.0.0.1:50190', '/repo/scripts/open-on-sidecar.sh')).toEqual({
            command: 'cmd',
            args: ['/c', 'start', '', 'http://127.0.0.1:50190'],
        });
    });
    it('Linux / 其它 → xdg-open', () => {
        expect(openBrowserCommandOf('linux', 'http://127.0.0.1:50190')).toEqual({
            command: 'xdg-open',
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
