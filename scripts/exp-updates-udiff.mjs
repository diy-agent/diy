#!/usr/bin/env node
// 实验：context updates JSON 里「嵌套 udiff」是否可行 —— 转义字符串 vs 行数组 vs 纯 set 整值
//
// 问题（另一台 diy2 转达）：updates 形状是按单元分组的 JSON 对象，例：
//   {"docs":{"causes":["更新了 testing.md"],"changes":[{"path":["git/diy/diy/docs/testing.md"],
//     "udiff":"@@ -12,3 +12,3 @@\n-旧行\n+新行"}]}}
// 探针：同一份中文长文档 + 同一条编辑，分别用
//   · str  —— "udiff": "@@ …\n-…\n+…"（单个字符串，\n 转义）
//   · arr  —— "udiff": ["@@ …", "-…", "+…"]（行字符串数组）
//   · set  —— 对照：不用 diff，"set": <整份新文本>
// 让模型读 updates JSON 后回答三个问题（bullet 条数 / 第 2 条 bullet 原文 / 混着的一个 set 项的值）。
//
// 跑法：node scripts/exp-updates-udiff.mjs [--repeats=8] [--concurrency=6] [--out=<路径>]

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENDPOINT = 'https://opencode.ai/inference/go/openai/v1/chat/completions';

const argv = Object.fromEntries(
    process.argv.slice(2).map((a) => {
        const m = /^--([^=]+)=(.*)$/.exec(a);
        return m ? [m[1], m[2]] : [a.replace(/^--/, ''), 'true'];
    }),
);
const REPEATS = Number(argv.repeats ?? 8);
const CONCURRENCY = Number(argv.concurrency ?? 6);
const MODEL = String(argv.model ?? 'deepseek-v4.1-flash');
const ACCOUNT = String(argv.account ?? 'fatfatjing');
const OUT = String(argv.out ?? join(tmpdir(), 'exp-updates-udiff.json'));

function readKey() {
    if (process.env.EXP_MODEL_KEY) return process.env.EXP_MODEL_KEY;
    const text = readFileSync(join(homedir(), '.diy2', 'model.yaml'), 'utf8');
    const re = new RegExp(`- type: apiKey\\s*\\n\\s*name: ${ACCOUNT}\\s*\\n\\s*data:\\s*\\n\\s*value: (\\S+)`);
    const m = re.exec(text);
    if (!m) throw new Error(`model.yaml 里找不到 account ${ACCOUNT} 的 apiKey`);
    return m[1];
}

// ── 小型 LCS unified diff（与 exp-json-patch.mjs 同一套口径）───────────
function unifiedDiff(aText, bText, context = 3) {
    const a = aText.split('\n');
    const b = bText.split('\n');
    const n = a.length;
    const m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
            dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const ops = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) {
            ops.push([' ', a[i]]);
            i += 1;
            j += 1;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            ops.push(['-', a[i]]);
            i += 1;
        } else {
            ops.push(['+', b[j]]);
            j += 1;
        }
    }
    while (i < n) ops.push(['-', a[i++]]);
    while (j < m) ops.push(['+', b[j++]]);

    const changed = [];
    for (let k = 0; k < ops.length; k += 1) if (ops[k][0] !== ' ') changed.push(k);
    if (changed.length === 0) throw new Error('没有变化');
    const hunks = [];
    let hs = Math.max(0, changed[0] - context);
    let he = Math.min(ops.length - 1, changed[0] + context);
    for (let k = 1; k < changed.length; k += 1) {
        const s = Math.max(0, changed[k] - context);
        const e = Math.min(ops.length - 1, changed[k] + context);
        if (s <= he + 1) he = Math.max(he, e);
        else {
            hunks.push([hs, he]);
            hs = s;
            he = e;
        }
    }
    hunks.push([hs, he]);

    const lines = [];
    for (const [from, to] of hunks) {
        let oldStart = 1;
        let newStart = 1;
        for (let k = 0; k < from; k += 1) {
            if (ops[k][0] !== '+') oldStart += 1;
            if (ops[k][0] !== '-') newStart += 1;
        }
        let oldCount = 0;
        let newCount = 0;
        for (let k = from; k <= to; k += 1) {
            if (ops[k][0] !== '+') oldCount += 1;
            if (ops[k][0] !== '-') newCount += 1;
        }
        lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
        for (let k = from; k <= to; k += 1) lines.push(`${ops[k][0]}${ops[k][1]}`);
    }
    return lines;
}

// ── 材料：docs/testing.md 的「黄金 fixture」一节里把两条 bullet 并成一条 ──
const DOC_PATH = 'git/diy/diy/docs/testing.md';
const OLD_DOC = readFileSync(join(HERE, '..', 'docs', 'testing.md'), 'utf8');

const OLD_2 =
    '- fixture 是**源码**，生成物一律 `fixtures/llm/gen/*.gen.ts`；`gen/` 进版本库，但别手改。\n' +
    '- **录制只含模型输出，不含工具执行结果** —— 测「工具失败」时 fixture 给调用，测试自己让工具抛错。';
const NEW_1 = '- fixture 是**源码**：生成物在 `fixtures/llm/gen/*.gen.ts`，**只录模型输出**（工具失败由测试自己抛）。';
if (!OLD_DOC.includes(OLD_2)) throw new Error('原材料没找到（OLD_2）');
const NEW_DOC = OLD_DOC.replace(OLD_2, NEW_1);
if (NEW_DOC === OLD_DOC) throw new Error('替换没生效');

const UDIFF_LINES = unifiedDiff(OLD_DOC, NEW_DOC);
const UDIFF_TEXT = UDIFF_LINES.join('\n');

const SECOND_CHANGE = { path: ['docs', 'reviewStatus'], set: '已复核' };

function updatesOf(variant) {
    const docChange =
        variant === 'str'
            ? { path: [DOC_PATH], udiff: UDIFF_TEXT }
            : variant === 'arr'
              ? { path: [DOC_PATH], udiff: UDIFF_LINES }
              : { path: [DOC_PATH], set: NEW_DOC };
    return {
        docs: {
            causes: ['更新了 docs/testing.md 的「黄金 fixture」一节'],
            changes: [docChange, SECOND_CHANGE],
        },
    };
}

// ── 提示词 ───────────────────────────────────────────────────────────
const SPEC = `updates JSON 的形状（帮助说明）：
· 顶层按单元分组（如 docs）；每组有 causes（为什么变）和 changes（本次变更列表）。
· change 的两种写法：
  · {"path":[…],"set":<新值>} —— 该路径的值整体替换为 set 的值。
  · {"path":[…],"udiff":<diff>} —— 对文本单元应用 unified diff 得到新文本；diff 的每一行有前缀：
    空格=上下文行、- = 删除的行、+ = 新增的行，@@ -a,b +c,d @@ 是旧/新起始行号与行数。
    udiff 有两种序列化方式（语义相同）：带 \\n 转义的单个字符串，或每行一个元素的字符串数组。`;

const SYSTEM = `你是 JSON 处理助手。下面给你一份文档的当前文本和一份针对它的 updates JSON。
请按 updates 把更新应用到文档上，然后回答问题。

输出要求：只输出一个 JSON 对象，不要解释，不要 markdown 代码块围栏，格式：
{"answers":{"bullets":<数字>,"bullet2":"<原文>","reviewStatus":"<值>"}}

其中：
· bullets = 更新后「## 黄金 fixture（LLM 回放）」一节里以 "- " 开头的要点的总条数（数字）
· bullet2 = 更新后该节第 2 条以 "- " 开头的要点的原文（不带 "- " 前缀，不折行）
· reviewStatus = updates 里 path 为 ["docs","reviewStatus"] 的 change 的值

${SPEC}

文档 ${DOC_PATH} 当前文本：
<<<
${OLD_DOC}
>>>`;

function userOf(variant) {
    return `updates JSON：\n${JSON.stringify(updatesOf(variant))}\n\n请应用更新后回答。`;
}

// ── 评分 ─────────────────────────────────────────────────────────────
const EXPECT = {
    bullets: 4,
    bullet2: NEW_1.replace(/^- /, '').trim(),
    reviewStatus: '已复核',
};

function normalize(s) {
    return String(s ?? '')
        .replace(/^["'“”]+|["'“”]+$/g, '')
        .replace(/^- /, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function parseModelJson(text) {
    if (typeof text !== 'string') return { ok: false };
    let t = text.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(t);
    if (fence) t = fence[1].trim();
    try {
        return { ok: true, value: JSON.parse(t) };
    } catch {
        /* 兜底 */
    }
    const s = t.indexOf('{');
    const e = t.lastIndexOf('}');
    if (s >= 0 && e > s) {
        try {
            return { ok: true, value: JSON.parse(t.slice(s, e + 1)) };
        } catch {
            /* fail */
        }
    }
    return { ok: false };
}

function score(content) {
    const parsed = parseModelJson(content);
    if (!parsed.ok) return { verdict: 'unparsable', detail: '输出不是合法 JSON' };
    const a = parsed.value?.answers ?? {};
    const diffs = [];
    if (Number(a.bullets) !== EXPECT.bullets) diffs.push(`bullets=${JSON.stringify(a.bullets)}`);
    if (normalize(a.bullet2) !== normalize(EXPECT.bullet2)) diffs.push(`bullet2=${JSON.stringify(String(a.bullet2).slice(0, 80))}`);
    if (normalize(a.reviewStatus) !== EXPECT.reviewStatus) diffs.push(`reviewStatus=${JSON.stringify(a.reviewStatus)}`);
    return diffs.length === 0 ? { verdict: 'correct', detail: null } : { verdict: 'wrong', detail: diffs.join('; ') };
}

// ── 请求 ─────────────────────────────────────────────────────────────
async function callModel(key, system, user) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const t0 = Date.now();
        try {
            const res = await fetch(ENDPOINT, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    authorization: `Bearer ${key}`,
                    'x-opencode-session': 'exp-updates-udiff-v1',
                },
                body: JSON.stringify({
                    model: MODEL,
                    messages: [
                        { role: 'system', content: system },
                        { role: 'user', content: user },
                    ],
                    max_tokens: 4000,
                    stream: false,
                }),
                signal: AbortSignal.timeout(300_000),
            });
            const text = await res.text();
            if (res.status === 429 || res.status >= 500) {
                if (attempt < 2) {
                    await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
                    continue;
                }
                return { error: `HTTP ${res.status}`, raw: text.slice(0, 500), ms: Date.now() - t0 };
            }
            if (!res.ok) return { error: `HTTP ${res.status}`, raw: text.slice(0, 500), ms: Date.now() - t0 };
            const json = JSON.parse(text);
            const choice = json.choices?.[0];
            return {
                content: choice?.message?.content ?? '',
                finish: choice?.finish_reason ?? null,
                usage: json.usage ?? null,
                ms: Date.now() - t0,
            };
        } catch (error) {
            if (attempt < 2) {
                await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
                continue;
            }
            return { error: String(error), ms: Date.now() - t0 };
        }
    }
    return { error: 'unreachable' };
}

async function main() {
    console.log(`model=${MODEL} account=${ACCOUNT} 变体=str,arr,set 每格 ${REPEATS} 次`);
    console.log(`udiff: ${UDIFF_LINES.length} 行 / ${UDIFF_TEXT.length} 字符；旧文档 ${OLD_DOC.split('\n').length} 行 → 新 ${NEW_DOC.split('\n').length} 行`);
    console.log('--- udiff 全文 ---\n' + UDIFF_TEXT + '\n---');

    const key = readKey();
    const jobs = [];
    for (const variant of ['str', 'arr', 'set']) {
        for (let r = 1; r <= REPEATS; r += 1) jobs.push({ variant, r });
    }

    const results = [];
    let cursor = 0;
    let done = 0;
    const worker = async () => {
        while (cursor < jobs.length) {
            const { variant, r } = jobs[cursor];
            cursor += 1;
            const out = await callModel(key, SYSTEM, userOf(variant));
            let scored = out.error ? { verdict: 'error', detail: out.error } : score(out.content);
            const rec = {
                variant,
                repeat: r,
                ...scored,
                usage: out.usage ?? null,
                ms: out.ms ?? null,
                content: out.content ?? null,
            };
            results.push(rec);
            done += 1;
            console.log(`[${done}/${jobs.length}] ${variant} #${r} → ${rec.verdict}${rec.detail ? ` (${rec.detail})` : ''}`);
        }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, () => worker()));

    const summary = {};
    for (const v of ['str', 'arr', 'set']) {
        const rs = results.filter((x) => x.variant === v);
        summary[v] = `${rs.filter((x) => x.verdict === 'correct').length}/${rs.length}`;
    }
    const cost = results.reduce((s, r) => s + (r.usage?.opencode?.list_cost ?? 0), 0);

    const outFile = OUT;
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, JSON.stringify({ model: MODEL, repeats: REPEATS, summary, udiff: UDIFF_TEXT, results }, null, 2));
    console.log('\n## 结果（正确数/次数）');
    for (const [k, v] of Object.entries(summary)) console.log(`- ${k}: ${v}`);
    console.log(`总花费(USD)=${cost.toFixed(5)}  结果写入 ${outFile}`);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
