// output-beat.test.ts —— `job wait` 期间的「还活着」证据（2026-12-13）。
//
// 判据只有一条：out.log **还在变长** ⇒ 报一次。不读内容、不 parse —— 一条一直在吐
// 构建日志的命令，在进度事实里不该是「5 分钟没动」（那会进 slow 档，看上去像卡死）。

import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { watchOutputGrowth } from '../src/job-tool';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('watchOutputGrowth', () => {
    it('日志变长 ⇒ 报心跳；不变长 ⇒ 不报', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'diy-beat-'));
        const log = join(dir, 'out.log');
        writeFileSync(log, 'line 1\n');

        let beats = 0;
        // 20ms 一探，避免测试睡 1s
        const stop = watchOutputGrowth(log, () => (beats += 1), 20);

        await sleep(70); // 只探不写：一次都不该报（首探只记基线）
        expect(beats).toBe(0);

        appendFileSync(log, 'line 2\n');
        await sleep(70);
        expect(beats).toBeGreaterThan(0);

        const seen = beats;
        await sleep(70); // 不再写：不应该继续报
        expect(beats).toBe(seen);

        stop();
        appendFileSync(log, 'line 3\n');
        await sleep(70);
        expect(beats).toBe(seen); // 停了就是停了（定时器不能跟着轮次跑到下一轮）
    });
});
