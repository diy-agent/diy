// trace-rotate.test.ts —— 本地 trace 的体积上限口径（u48）。
//
// 用户 2026-12-10：「拆 + 给本地加体积上限」——正文默认开（u47）之后一轮就 ~600KB，
// 「5 个文件 / 14 天」不够说清「盘上最多占多少」，而且得能调。
//
// 判据：
//   R1 缺省：10MB × 6 份（当前 + 5 个历史）× 14 天
//   R2 env 能改每一项；0 = 该项不限（0 份 / 0 天 = 不保留历史 / 不按天清）
//   R3 写错了（不是数字 / 负数）⇒ 退回缺省，不因为「配置写错」把轮转关掉

import { describe, expect, it } from 'vitest';

import { traceCapText, traceRotateOf } from '../server/trace';

describe('R1/R2/R3 本地 trace 上限', () => {
    it('缺省：10MB × 6 份 × 14 天', () => {
        const rotate = traceRotateOf({});
        expect(rotate.maxBytes).toBe(10 * 1024 * 1024);
        expect(rotate.maxFiles).toBe(5);
        expect(rotate.maxDays).toBe(14);
        expect(traceCapText({})).toBe('10MB × 6 份 × 14 天');
    });

    it('env 能改每一项（0 = 不限）', () => {
        const rotate = traceRotateOf({
            DIY2_TRACE_MAX_BYTES: '2097152',
            DIY2_TRACE_MAX_FILES: '2',
            DIY2_TRACE_MAX_DAYS: '0',
        });
        expect(rotate).toEqual({ maxBytes: 2097152, maxFiles: 2, maxDays: 0 });
        expect(traceCapText({ DIY2_TRACE_MAX_BYTES: '2097152', DIY2_TRACE_MAX_FILES: '2' })).toBe('2MB × 3 份 × 14 天');
    });

    it('写错了退回缺省（不因为配置写错就把轮转关掉）', () => {
        expect(traceRotateOf({ DIY2_TRACE_MAX_BYTES: 'abc' }).maxBytes).toBe(10 * 1024 * 1024);
        expect(traceRotateOf({ DIY2_TRACE_MAX_FILES: '-1' }).maxFiles).toBe(5);
        expect(traceRotateOf({ DIY2_TRACE_MAX_DAYS: '  ' }).maxDays).toBe(14);
    });
});
