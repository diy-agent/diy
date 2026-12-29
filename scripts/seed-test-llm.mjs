#!/usr/bin/env node
// seed-test-llm.mjs —— 把 `DIY_TEST_LLM_*` 三件套写成一份能直接用的自定义 provider。
//
// 谁调：`scripts/seed-run-home.sh`（准备 lab 数据根时）。也允许手跑：
//   node scripts/seed-test-llm.mjs --home run/diy/lab \
//     --base-url https://opencode.ai/inference/go/openai/v1 --api-key "$OPENCODE_API_KEY" \
//     --model deepseek-v4.1-flash
//
// 为什么要「合并」而不是直接覆写整份文件：`model/config.yaml` 里通常已经有生产 provider 的账号，
// 整份覆写等于把人的配置删了。这里只碰 `customProviders.diy-test` / `model/sources/custom.json`
// 的 `diy-test` 两个块，其余原样保留（键序也尽量保留 —— 人的文件还是人能读的样子）。
//
// 2026-12-29 起模型配置在 `<数据根>/model/`：`config.yaml`（配置层）+ `sources/custom.json`
// （自定义 provider 规格，统一 models.dev 格式的 JSON）。
//
// 为什么写 **custom** 而不是往 stdProviders 里加：std provider 的模型规格来自 models.dev
// 快照，凭空加一个 std provider 只会得到「配了账号但没有模型」。自定义 provider 的规格来自
// `sources/custom.json`，是唯一能自给自足的一档。

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
function arg(name, fallback) {
    const index = args.indexOf(`--${name}`);
    if (index === -1) {
        if (fallback === undefined) throw new Error(`缺 --${name}`);
        return fallback;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${name} 需要一个值`);
    return value;
}

const home = arg('home');
const baseUrl = arg('base-url');
const apiKey = arg('api-key');
const model = arg('model');
/** 账号名（`account@provider/model` 里的 account 段）与 provider id */
const ACCOUNT = arg('account', 'diy-test');
const PROVIDER = arg('provider', 'diy-test');

// yaml 是仓内依赖（js-yaml）；用 createRequire 拿 CJS 导出，避免 ESM/CJS 互操作坑
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { load: loadYaml, dump: dumpYaml } = require('js-yaml');

/** 读一份 yaml；不存在 / 空文件 ⇒ {}（不报错：全新数据根是常态） */
function readYaml(path) {
    if (!existsSync(path)) return {};
    const text = readFileSync(path, 'utf8');
    if (text.trim() === '') return {};
    const parsed = loadYaml(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`${path} 顶层必须是映射（现在是 ${Array.isArray(parsed) ? '数组' : typeof parsed}）`);
    }
    return parsed;
}

function writeYaml(path, value) {
    // 行宽放开：长 api 地址不折行，diff 里好读
    writeFileSync(path, dumpYaml(value, { lineWidth: 200, noRefs: true, sortKeys: false }), { mode: 0o600 });
}

const modelDir = join(home, 'model');
const sourcesDir = join(modelDir, 'sources');
mkdirSync(sourcesDir, { recursive: true });

/** 读一份 JSON 映射；不存在 ⇒ {} */
function readJson(path) {
    if (!existsSync(path)) return {};
    const text = readFileSync(path, 'utf8');
    if (text.trim() === '') return {};
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`${path} 顶层必须是对象`);
    }
    return parsed;
}

function writeJson(path, value) {
    writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}

// ── sources/custom.json：provider 的**模型规格**（目录里「有哪些模型」的唯一来源） ──
const specPath = join(sourcesDir, 'custom.json');
const spec = readJson(specPath);
spec[PROVIDER] = {
    name: '测试用真模型（seed-test-llm）',
    npm: '@ai-sdk/openai-compatible',
    api: baseUrl,
    env: ['DIY_TEST_LLM_KEY'],
    doc: '由 scripts/seed-test-llm.mjs 从 DIY_TEST_LLM_* 生成；随时可删（删了 lab 就没模型）',
    models: {
        [model]: {
            name: model,
            // 窗口 / 输出上限：**必须给**，否则压缩水位与 maxOutputTokens 都推不出来
            // （contextWindowOf 未知 ⇒ 永不触发压缩；maxOutputTokensOf 退到场景缺省）
            limit: { context: 128_000, output: 8_192 },
            attachment: false,
            reasoning: false,
            tool_call: true,
            temperature: true,
        },
    },
};
writeJson(specPath, spec);

// ── model/config.yaml：账号（key）+ 默认模型 ──
const configPath = join(modelDir, 'config.yaml');
const config = readYaml(configPath);
config.customProviders = { ...(config.customProviders ?? {}) };
config.customProviders[PROVIDER] = {
    accounts: [{ name: ACCOUNT, type: 'apiKey', data: { value: apiKey } }],
};
// 默认模型指向它 —— 否则新房间还是拿不到可用模型（defaultModel 是「没选过模型」时的落点）。
// 只在没有 defaultModel 时写：不覆盖人已经选好的模型。
if (typeof config.defaultModel !== 'string' || config.defaultModel.trim() === '') {
    config.defaultModel = `${ACCOUNT}@${PROVIDER}/${model}`;
}
writeYaml(configPath, config);

console.log(`+ ${specPath}（provider ${PROVIDER}，模型 ${model}）`);
console.log(`+ ${configPath}（账号 ${ACCOUNT}${config.defaultModel === `${ACCOUNT}@${PROVIDER}/${model}` ? '，并设为 defaultModel' : ''}）`);
console.log(`  模型 key：${ACCOUNT}@${PROVIDER}/${model}`);
