// recovery-page.test.ts —— 启动失败恢复页（u59）：按钮与动作齐全，经 window.diyRecovery 走 IPC。
import { describe, expect, it } from 'vitest';

import { recoveryPageHtml } from '../src/recovery-page-html';

describe('恢复页 HTML', () => {
    it('包含全部可操作动作（重试 / 结束占用进程 / 换端口 / 打开数据根 / 打开日志 / 复制诊断 / 退出）', () => {
        const html = recoveryPageHtml();
        for (const action of ['retry', 'kill', 'port', 'open-home', 'open-log', 'copy', 'quit']) {
            expect(html).toContain(`data-action="${action}"`);
        }
        expect(html).toContain('window.diyRecovery');
        expect(html).toContain('重试启动');
        expect(html).toContain('结束占用进程');
        expect(html).toContain('换端口重试');
    });

    it('只经 preload 的 diyRecovery 与主进程通信（不直接 require electron / node）', () => {
        const html = recoveryPageHtml();
        expect(html).not.toContain('require(');
        expect(html).not.toContain('child_process');
    });
});
