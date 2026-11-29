// 续跑总闸的单测：几件事必须钉住 ——
//   ① `off` 时**一次都不点火**（否则生产库副本里的未投递消息还是会被跑一遍）；
//   ② `off` 时给得出那句「为什么不续跑、怎么开」，且 `auto` 时不打（一个进程只说一次，
//      由入口调 `resumeNotice`；迁移页 onDone 那条路不该重复说）；
//   ③ 迁移态还没 app 时传 undefined 不炸（入口那两处就是这个形状）。

import { describe, expect, it, vi } from 'vitest';

import type { Diy2Config } from '../server/config';
import { resumeIfEnabled, resumeNotice } from '../server/resume';

const configOf = (resume: 'auto' | 'off'): Diy2Config => ({ resume }) as Diy2Config;

describe('resumeIfEnabled', () => {
    it('off：不调用续跑', () => {
        const resume = vi.fn(async () => {});
        resumeIfEnabled(configOf('off'), resume);
        expect(resume).not.toHaveBeenCalled();
    });

    it('auto：点火一次', () => {
        const resume = vi.fn(async () => {});
        resumeIfEnabled(configOf('auto'), resume);
        expect(resume).toHaveBeenCalledTimes(1);
    });

    it('auto 但没有 app（迁移态）不炸', () => {
        expect(() => resumeIfEnabled(configOf('auto'), undefined)).not.toThrow();
    });
});

describe('resumeNotice', () => {
    it('off：给一句可执行的提示（带 --resume auto）', () => {
        expect(resumeNotice(configOf('off'))).toMatch(/--resume auto/);
    });

    it('auto：没什么好说的', () => {
        expect(resumeNotice(configOf('auto'))).toBeNull();
    });
});
