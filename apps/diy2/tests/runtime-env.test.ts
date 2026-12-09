// runtime-env.test.ts —— 入口把运行时身份交代给下游包（u12 的判据：dev 下不设变量也有正文）。
//
// 为什么要有这一份：`declareRuntimeEnv` 存在的唯一原因是一次**静默偏差** ——
// 两个入口都交代了 `DIY_HOME` / `DIY_MODEL_CONFIG`，却没人交代 `DIY_ENV`，
// 于是 `contentCapturePlanOf()` 把每个 lab 实例都当生产，观测正文缺省关。
//
// 判据：
//   E1 三件都写进变量表（含 `DIY_ENV`）
//   E2 `DIY_ENV` 与 `DIY_MODEL_CONFIG` 是**覆盖**（继承来的 production / 别人的 model.yaml 不许留）
//   E3 `DIY_HOME` 是**补缺**（调用方显式给的优先）
//   E4 端到端：dev 环境不设任何开关 ⇒ 正文捕获**开着**（这才是 u12 那句验收）

import { describe, expect, it } from 'vitest';

import { contentCapturePlanOf } from '@diy-agent/entity-runtime';
import { declareRuntimeEnv, tildify } from '../server/runtime-env';

describe('declareRuntimeEnv', () => {
    it('E1 三件都写进变量表', () => {
        const env: NodeJS.ProcessEnv = {};
        const applied = declareRuntimeEnv({ home: '/tmp/h', modelConfigPath: '/tmp/h/model.yaml', env: 'development' }, env);
        expect(env['DIY_HOME']).toBe('/tmp/h');
        expect(env['DIY_MODEL_CONFIG']).toBe('/tmp/h/model.yaml');
        expect(env['DIY_ENV']).toBe('development');
        expect(applied).toEqual({ home: '/tmp/h', modelConfigPath: '/tmp/h/model.yaml', env: 'development' });
    });

    it('E2 继承来的 production / 别人的 model.yaml 一律被覆盖', () => {
        const env: NodeJS.ProcessEnv = {
            DIY_ENV: 'production',
            DIY_MODEL_CONFIG: '~/.diy/model.yaml',
            DIY_HOME: '/tmp/h',
        };
        declareRuntimeEnv({ home: '/tmp/h', modelConfigPath: '/tmp/h/model.yaml', env: 'development' }, env);
        // 一个 lab 实例若留着 `production`，它自己关掉 dev 专属能力却以为在跑开发态
        expect(env['DIY_ENV']).toBe('development');
        expect(env['DIY_MODEL_CONFIG']).toBe('/tmp/h/model.yaml');
    });

    it('E3 DIY_HOME 是补缺：调用方显式给的优先', () => {
        const env: NodeJS.ProcessEnv = { DIY_HOME: '/explicit/home' };
        declareRuntimeEnv({ home: '/computed', modelConfigPath: '/computed/model.yaml', env: 'test' }, env);
        expect(env['DIY_HOME']).toBe('/explicit/home');
    });
});

describe('E4 端到端：dev 不设任何开关 ⇒ 正文捕获开着', () => {
    it('development 下 contentCapturePlanOf 缺省 enabled', () => {
        // 只留入口会写的那三个变量（模拟 lab 进程的真实环境面）
        const env: NodeJS.ProcessEnv = {};
        declareRuntimeEnv({ home: '/tmp/h', modelConfigPath: '/tmp/h/model.yaml', env: 'development' }, env);
        expect(contentCapturePlanOf(env).enabled).toBe(true);
    });

    it('production 下缺省关（生产仍受控）', () => {
        const env: NodeJS.ProcessEnv = {};
        declareRuntimeEnv({ home: '/tmp/h', modelConfigPath: '/tmp/h/model.yaml', env: 'production' }, env);
        expect(contentCapturePlanOf(env).enabled).toBe(false);
    });

    it('生产的库用 DIY2_OTEL_CONTENT=1 仍能强制开（排障不受模式挡）', () => {
        const env: NodeJS.ProcessEnv = { DIY2_OTEL_CONTENT: '1' };
        declareRuntimeEnv({ home: '/tmp/h', modelConfigPath: '/tmp/h/model.yaml', env: 'production' }, env);
        expect(contentCapturePlanOf(env).enabled).toBe(true);
    });
});

describe('tildify', () => {
    it('家目录前缀换成 ~（启动行不写死用户名）', () => {
        expect(tildify('/home/x/run/diy2/lab', '/home/x')).toBe('~/run/diy2/lab');
        expect(tildify('/home/x', '/home/x')).toBe('~');
        expect(tildify('/other/place', '/home/x')).toBe('/other/place');
    });
});
