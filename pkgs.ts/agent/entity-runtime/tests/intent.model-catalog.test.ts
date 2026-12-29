// intent.model-catalog.test.ts —— 模型接入的**真源**：目录（model.yaml）而不是代码里的表。
//
// 锁三件事：
//   1. 端点来自目录里该 provider 的 spec（不是写死的 PROVIDER_API）；
//   2. key 来自目录里该账号（不是写死的环境变量名 PROVIDER_ENV）；
//   3. 找不到 / 配错时**响亮失败**，并指出数据根在哪（旧版会静默退回默认模型 + 别人的 key）。

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultModelKeyOf, modelConfigPath, modelHome, modelOf } from '@diy-agent/model-runtime';
import { useModelHome, type ModelHome } from './support/model-home';
import { testProviderStrategies } from './support/inject';

let modelHomeDir: ModelHome;

beforeEach(() => {
    modelHomeDir = useModelHome();
});

afterEach(() => {
    modelHomeDir.restore();
});

describe('模型接入只看目录', () => {
    it('modelHome = model.yaml 所在目录（目录包按目录读三个文件）', async () => {
        expect(modelConfigPath()).toBe(modelHomeDir.configPath);
        expect(modelHome()).toBe(modelHomeDir.home);
    });

    it('按 account@provider/model 建出模型，端点取自目录 spec', async () => {
        const model = modelOf('main@acme/fast', { providerStrategies: testProviderStrategies }) as unknown as {
            modelId?: string;
            provider?: string;
        };
        expect(model.modelId).toBe('fast');
        // ai-sdk 的 openai-compatible 用 `name` 当 provider 标识（我们传的就是目录里的 providerId）
        expect(model.provider).toContain('acme');
    });

    it('目录里没有这个模型 ⇒ 报错并指出数据根', async () => {
        expect(() => modelOf('main@acme/nope', { providerStrategies: testProviderStrategies })).toThrow(
            /模型目录里没有 acme\/nope/,
        );
    });

    it('目录里没有这个 provider ⇒ 同样是这条错（不是偷偷用别人的端点）', async () => {
        expect(() => modelOf('main@ghost/fast', { providerStrategies: testProviderStrategies })).toThrow(
            /模型目录里没有 ghost\/fast/,
        );
    });

    it('模型在目录里但被 filter.exclude 关了 ⇒ 说「未启用、禁止使用」，不是「目录里没有」', async () => {
        modelHomeDir.restore();
        modelHomeDir = useModelHome({
            modelYaml: `defaultModel: main@acme/fast
customProviders:
  acme:
    accounts:
      - type: apiKey
        name: main
        data:
          value: sk-acme-1234
    filter:
      exclude: [fast]
`,
        });
        expect(() => modelOf('main@acme/fast', { providerStrategies: testProviderStrategies })).toThrow(
            /acme\/fast 未启用，禁止使用/,
        );
        expect(() => modelOf('main@acme/fast', { providerStrategies: testProviderStrategies })).not.toThrow(
            /模型目录里没有/,
        );
        // 机器可读事实给错卡画「启用」按钮用
        try {
            modelOf('main@acme/fast', { providerStrategies: testProviderStrategies });
        } catch (error) {
            expect(error).toMatchObject({
                code: 'model/disabled',
                providerId: 'acme',
                modelId: 'fast',
                reason: 'disabled',
            });
        }
    });

    it('不在 filter.include 白名单里 ⇒ 同样是「未启用」（原因不同）', async () => {
        modelHomeDir.restore();
        modelHomeDir = useModelHome({
            modelYaml: `defaultModel: main@acme/fast
customProviders:
  acme:
    accounts:
      - type: apiKey
        name: main
        data:
          value: sk-acme-1234
    filter:
      include: [other]
`,
        });
        expect(() => modelOf('main@acme/fast', { providerStrategies: testProviderStrategies })).toThrow(
            /不在 config\.yaml 的 filter\.include 白名单里/,
        );
    });

    it('provider 有、账号没有 ⇒ 报错并带数据根（不静默退回第一个账号）', async () => {
        expect(() => modelOf('nobody@acme/fast', { providerStrategies: testProviderStrategies })).toThrow(
            /取不到 acme\/nobody 的 key/,
        );
    });

    it('空 key = 用目录的 defaultModel（房间没选过模型也发得出去）', async () => {
        // 行里只存「人选过的」，没选过就是空串 —— 缺省在发送时现算。这条锁的是
        // 「配置后补能自愈」：先建房间（当时没配置）→ 后来配上 model.yaml → 不用改行。
        expect(defaultModelKeyOf()).toBe('main@acme/fast');
        const model = modelOf('', { providerStrategies: testProviderStrategies }) as unknown as { modelId?: string };
        expect(model.modelId).toBe('fast');
    });

    it('空 key 且目录没有 defaultModel ⇒ 报错并指出数据根（不拿空 key 去发）', async () => {
        modelHomeDir.restore();
        modelHomeDir = useModelHome({ modelYaml: 'customProviders: {}\n' });
        expect(defaultModelKeyOf()).toBeUndefined();
        expect(() => modelOf('', { providerStrategies: testProviderStrategies })).toThrow(/没有指定模型/);
        expect(() => modelOf('', { providerStrategies: testProviderStrategies })).toThrow(/config\.yaml/);
    });

    it('会话 id 只影响请求头，不影响解析（不给也不炸）', async () => {
        const withoutSession = modelOf('main@acme/fast', { providerStrategies: testProviderStrategies }) as unknown as {
            modelId?: string;
        };
        const withSession = modelOf('main@acme/fast', {
            providerStrategies: testProviderStrategies,
            sessionId: 'chat-1',
        }) as unknown as { modelId?: string };
        expect(withoutSession.modelId).toBe('fast');
        expect(withSession.modelId).toBe('fast');
    });
});
