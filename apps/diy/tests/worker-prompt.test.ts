// worker-prompt.test.ts —— 给 worker 的首条任务说明（Work #352 u8：工作目录）。
//
// 钉：
//   · 带 workDir → 拼上路径 + 「先读 brief.md」+ 目录约定（brief.md / notes/ / files/）；
//   · 不给 workDir → 不出工作目录段（老口径不漂）。

import { describe, expect, it } from 'vitest';

import { buildWorkerPrompt } from '../server/worker-prompt';

describe('buildWorkerPrompt：工作目录（Work #352 u8）', () => {
    it('带 workDir：路径 + 先读 brief.md + 目录约定', () => {
        const text = buildWorkerPrompt({ title: '做件事', workDir: '/home/me/.diy/tasks/2027-01-02/w1' });
        expect(text).toContain('/home/me/.diy/tasks/2027-01-02/w1');
        expect(text).toContain('先读 brief.md');
        expect(text).toContain('notes/');
        expect(text).toContain('files/');
    });

    it('不给 workDir：不出工作目录段', () => {
        const text = buildWorkerPrompt({ title: '做件事' });
        expect(text).not.toContain('工作目录');
        expect(text).not.toContain('brief.md');
    });
});
