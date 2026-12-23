// eval-a2ui.mts —— 真模型 A2UI 冒烟（手动跑；不走默认 test，花钱且需要 key）。
//
// 对应单测：tests/a2ui-hint.test.ts / tests/a2ui-mode.test.ts（不调 LLM）。
// 本脚本验证「提示词真的能逼出 A2UI」：同一模型、同一题，用 A2UI_COMPOSER_HINT
// 作为 system，看回答里是否出现 `a2ui` / `a2ui-express` 围栏。
//
// 环境变量（与 @diy-agent/test-llm 同一套，不读数据根 / 不存 key）：
//   DIY_TEST_LLM_BASE_URL  https://opencode.ai/inference/go/openai/v1
//   DIY_TEST_LLM_KEY       API key（或 $VAR 形式）
//   DIY_TEST_LLM_MODEL     deepseek-v4.1-flash
//
// 用法（在 worktree）：
//   ./pkgs.ts/agent/entity-runtime/sha.sh eval-a2ui [--samples 2]
import { A2UI_COMPOSER_HINT } from '../src/a2ui-mode.ts';

interface Env {
    baseURL: string;
    apiKey: string;
    model: string;
}
function envOf(): Env | { error: string } {
    const e = process.env;
    const baseURL = (e['DIY_TEST_LLM_BASE_URL'] ?? '').trim().replace(/\/+$/, '');
    const rawKey = (e['DIY_TEST_LLM_KEY'] ?? '').trim();
    const model = (e['DIY_TEST_LLM_MODEL'] ?? '').trim();
    if (!baseURL || !rawKey || !model) {
        return {
            error: [
                '未配置测试用真模型（设置 DIY_TEST_LLM_*）：',
                '  export DIY_TEST_LLM_BASE_URL=https://opencode.ai/inference/go/openai/v1',
                '  export DIY_TEST_LLM_KEY=$OPENCODE_API_KEY',
                '  export DIY_TEST_LLM_MODEL=deepseek-v4.1-flash',
            ].join('\n'),
        };
    }
    const apiKey = rawKey.startsWith('$') ? (e[rawKey.slice(1)] ?? '') : rawKey;
    if (apiKey === '') return { error: `DIY_TEST_LLM_KEY 指向 ${rawKey}，但它没有值` };
    return { baseURL, apiKey, model };
}

const FACTS =
    '已知项目信息：diy 是 TypeScript monorepo：apps/diy2 只做装配（server 是 RPC 面、src 是前端）；' +
    'pkgs.ts 下有 ui/*、agent/*、core/*、model/* 与 remote/*；scripts 是 sha.sh 与护栏；docs 是规范与计划；' +
    'pkgs/ 的 Python 包已归档。请用 20 步以内的工作介绍当前项目架构。不要调用工具，直接根据上面信息回答。';
const PROMPTS = [FACTS, '对比 A2UI 和 mermaid 的适用场景，给我一个建议。'];

function samplesArg(argv: string[]): number {
    const at = argv.indexOf('--samples');
    const n = at >= 0 ? Number(argv[at + 1]) : 2;
    return Number.isInteger(n) && n > 0 && n <= 10 ? n : 2;
}

async function chat(env: Env, system: string, user: string, session: string): Promise<string> {
    const headers: Record<string, string> = {
        'content-type': 'application/json',
        authorization: `Bearer ${env.apiKey}`,
    };
    if (env.baseURL.includes('opencode.ai')) headers['x-opencode-session'] = session;
    const res = await fetch(`${env.baseURL}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            model: env.model,
            temperature: 0.3,
            max_tokens: 1800,
            messages: [
                { role: 'system', content: A2UI_COMPOSER_HINT },
                { role: 'user', content: user },
            ],
        }),
    });
    const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        error?: unknown;
    };
    if (!json.choices) throw new Error(`模型请求失败：${JSON.stringify(json.error ?? json).slice(0, 300)}`);
    return json.choices[0]?.message?.content ?? '';
}

function hasA2UI(text: string): boolean {
    return /```a2ui(?:-express)?\n/.test(text);
}

const env = envOf();
if ('error' in env) {
    console.error(env.error);
    process.exit(1);
}
const samples = samplesArg(process.argv.slice(2));
let failures = 0;
let total = 0;
for (const [pi, prompt] of PROMPTS.entries()) {
    for (let i = 0; i < samples; i++) {
        total++;
        try {
            const out = await chat(env, A2UI_COMPOSER_HINT, prompt, `diy2-a2ui-eval-${Date.now()}-${pi}-${i}`);
            const ok = hasA2UI(out);
            if (!ok) failures++;
            console.log(
                `[${ok ? 'PASS' : 'FAIL'}] prompt#${pi + 1} sample#${i + 1} · ${out.length} chars · ${out.replace(/\n/g, ' ').slice(0, 120)}`,
            );
        } catch (error) {
            failures++;
            console.error(`[ERROR] prompt#${pi + 1} sample#${i + 1}: ${(error as Error).message}`);
        }
    }
}
console.log(`\n${total - failures}/${total} 出 A2UI（model=${env.model}）`);
process.exit(failures === 0 ? 0 : 1);
