// throttleToolOutput —— 工具输出的「活证据」节流（2026-12-13）。
//
// 为什么要它：`tail -f` / `yes` 这类每秒几千块的输出，逐块转成心跳是白烧 CPU，
// 而界面文案精度只到秒（「有进展 3s前」）。这条测试钉住三件事：
//   同一个工具调用 1s 内只放一次；不同 toolCallId 各算各的；1s 之后重新放行。

import { describe, expect, it } from 'vitest';

import { throttleToolOutput } from '../../chat-tools/src/index';

describe('throttleToolOutput', () => {
    it('同一个工具调用：1s 内只放一次，过了窗口再放', async () => {
        let now = 1_000;
        const got: string[] = [];
        const beat = throttleToolOutput((info) => got.push(info.toolCallId ?? '?'), () => now, 1_000);

        beat({ tool: 'bash', toolCallId: 'call-A' });
        now += 200;
        beat({ tool: 'bash', toolCallId: 'call-A' }); // 被节流
        now += 900;
        beat({ tool: 'bash', toolCallId: 'call-A' }); // 1.1s 之后：放行

        expect(got).toEqual(['call-A', 'call-A']);
    });

    it('不同 toolCallId 各算各的（同名工具并发不互相吃掉心跳）', async () => {
        let now = 1_000;
        const got: string[] = [];
        const beat = throttleToolOutput((info) => got.push(info.toolCallId ?? '?'), () => now);

        beat({ tool: 'bash', toolCallId: 'call-A' });
        beat({ tool: 'bash', toolCallId: 'call-B' });
        now += 100;
        beat({ tool: 'bash', toolCallId: 'call-A' }); // 被节流
        beat({ tool: 'bash', toolCallId: 'call-B' }); // 被节流

        expect(got).toEqual(['call-A', 'call-B']);
    });
});
