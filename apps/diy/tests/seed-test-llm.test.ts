// tests/seed-test-llm.test.ts —— `scripts/seed-test-llm.mjs` 的产物必须**真能被目录吃进去**。
//
// 为什么值得单独测：这个脚本生成的是 lab 实例的「能真发请求」配置，而它的失败模式全是
// **静默的**：
//   · `model/sources/custom.json` 少写一个块 ⇒ 自定义 provider 一个模型都没有（不报错，只是没得选）
//   · `limit` 缺字段 ⇒ `contextWindowOf` 返回 undefined ⇒ **永不触发压缩**
//   · `defaultModel` 没落 ⇒ 新房间拿不到可用模型
//   · 整份覆写 `model/config.yaml` ⇒ 把人的生产账号删了
// 所以判据不取「脚本跑了没」，取「`loadCatalog` 读得出这个模型、生产配置还在、重跑不变胖」。

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadCatalog, readDefaultModel } from '@diy-agent/model-catalog';
import { afterEach, describe, expect, it } from 'vitest';

// 仓根：本文件在 apps/diy/tests/ 下
const repoRoot = join(import.meta.dirname, '..', '..', '..');
const scriptPath = join(repoRoot, 'scripts', 'seed-test-llm.mjs');

const homes: string[] = [];
function tmpHome(): string {
    const dir = mkdtempSync(join(tmpdir(), 'seed-test-llm-'));
    homes.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 跑生成器（与 `seed-run-home.sh` 里那条命令同形） */
function seed(home: string, input: { baseUrl?: string; apiKey?: string; model?: string } = {}): void {
    execFileSync(
        process.execPath,
        [
            scriptPath,
            '--home',
            home,
            '--base-url',
            input.baseUrl ?? 'https://llm.example/openai/v1',
            '--api-key',
            input.apiKey ?? 'sk-seed-0001',
            '--model',
            input.model ?? 'test-model-1',
        ],
        { stdio: 'pipe' },
    );
}

function catalogOf(home: string): Array<Record<string, unknown>> {
    // `DIY_MODEL_CONFIG` 会在别的测试里被改过：这里显式按 home 传，不读 env
    return loadCatalog(join(home, 'model')) as unknown as Array<Record<string, unknown>>;
}

describe('scripts/seed-test-llm.mjs', () => {
    it('生成的 provider 真能被目录读出来（含上下文窗口与输出上限）', () => {
        const home = tmpHome();
        seed(home);

        const entries = catalogOf(home).filter((entry) => entry['providerId'] === 'diy-test');
        expect(entries).toHaveLength(1);
        const entry = entries[0]!;
        expect(entry['modelId']).toBe('test-model-1');
        expect(entry['baseURL'] ?? entry['api']).toBe('https://llm.example/openai/v1');
        // 这两项缺了就是静默故障：窗口未知 ⇒ 永不压缩；output 未知 ⇒ 吃服务端缺省被截断
        expect(entry['contextWindow']).toBe(128_000);
        expect(entry['maxOutputTokens']).toBe(8_192);
    });

    it('落 defaultModel（否则新房间仍然没有可用模型）', () => {
        const home = tmpHome();
        seed(home);
        expect(readDefaultModel(join(home, 'model'))).toBe('diy-test@diy-test/test-model-1');
    });

    it('已有生产配置时**不删**别的 provider，也不覆盖人选好的 defaultModel', () => {
        const home = tmpHome();
        mkdirSync(join(home, 'model', 'sources'), { recursive: true });
        writeFileSync(
            join(home, 'model', 'config.yaml'),
            [
                'stdProviders:',
                '  opencode-go:',
                '    accounts:',
                '      - type: apiKey',
                '        name: prod',
                '        data:',
                '          value: sk-prod-SURVIVE',
                'defaultModel: prod@opencode-go/big-model',
                '',
            ].join('\n'),
        );
        seed(home);

        const text = readFileSync(join(home, 'model', 'config.yaml'), 'utf8');
        expect(text).toContain('sk-prod-SURVIVE');
        expect(text).toContain('opencode-go');
        expect(text).toContain('sk-seed-0001');
        // 人已经选好的模型不动（这条以前是「无条件写 defaultModel」会踩的坑）
        expect(readDefaultModel(join(home, 'model'))).toBe('prod@opencode-go/big-model');
    });

    it('重跑幂等：换模型/换 key 后只剩一份，不堆历史', () => {
        const home = tmpHome();
        seed(home, { model: 'old-model', apiKey: 'sk-old' });
        seed(home, { model: 'new-model', apiKey: 'sk-new' });

        const spec = JSON.parse(readFileSync(join(home, 'model', 'sources', 'custom.json'), 'utf8')) as Record<string, unknown>;
        // JSON 对象天然键唯一：顶层只有一份 `diy-test`
        expect(Object.keys(spec)).toEqual(['diy-test']);
        expect(JSON.stringify(spec)).not.toContain('old-model');
        expect(JSON.stringify(spec)).toContain('new-model');

        const config = readFileSync(join(home, 'model', 'config.yaml'), 'utf8');
        expect(config).not.toContain('sk-old');
        expect(config).toContain('sk-new');
        expect(config.match(/^  diy-test:/gm)).toHaveLength(1);
    });

    it('全新数据根（两个文件都不存在）也能建出来', () => {
        const home = tmpHome();
        expect(existsSync(join(home, 'model', 'config.yaml'))).toBe(false);
        seed(home);
        expect(existsSync(join(home, 'model', 'config.yaml'))).toBe(true);
        expect(existsSync(join(home, 'model', 'sources', 'custom.json'))).toBe(true);
        expect(catalogOf(home)).toHaveLength(1);
    });

    it('顶层不是映射的文件 → 报错退出（不静默写坏人的配置）', () => {
        const home = tmpHome();
        mkdirSync(join(home, 'model', 'sources'), { recursive: true });
        writeFileSync(join(home, 'model', 'config.yaml'), '- 这是数组\n- 不是映射\n');
        expect(() => seed(home)).toThrow();
        // 原文没被改成别的东西
        expect(readFileSync(join(home, 'model', 'config.yaml'), 'utf8')).toContain('这是数组');
    });
});
