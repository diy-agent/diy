#!/usr/bin/env node
// 实验：RFC 7396 JSON Merge Patch vs RFC 6902 JSON Patch —— 哪个更容易被 deepseek-v4.1-flash 理解
//
// 做法：拿**当前 system 上下文的真实快照**（scripts/exp-json-patch.fixture.json：tools / conventions / help / vars，
// 就是 bot 每轮真正收到的那份 JSON 上下文）当待更新文档；对每件事各写一份「等价」的 merge patch 与 JSON patch，
// 让模型把更新应用到文档上、输出更新后的完整 JSON，跟本地实现算出的标准答案做深度比较。
//
// 两个 arm：
//   · rfc-name   —— 只报 RFC 名字（测模型自己对两种格式的掌握）
//   · spec-brief —— 附一两句语义摘要（测「照着说明做」时的差距）
//
// 跑法：node scripts/exp-json-patch.mjs [--repeats=3] [--concurrency=6]
//        [--arms=rfc-name,spec-brief] [--forms=merge,jsonpatch|pathset|anchor|udiff] [--cases=c1,c2]
//        [--mode=apply|probe] [--doc-format=json|yaml] [--doc-text=compact|pretty]
//        [--rescore=<results.json>]
//        [--model=deepseek-v4.1-flash] [--account=fatfatjing] [--out=<路径>]
//
// 新格式（粗测，仅 c2/c5/c6/c9/c10 有五套载荷）：
//   pathset —— {"changes":[{"path":["vars","kb","app/"],"delete":true},{"path":[…],"set":…}]}（键名数组，无转义）
//   anchor  —— 对 pretty 文档文本的 {edits:[{find,replace}]}（find 必须唯一）
//   udiff   —— 对 pretty 文档文本的 unified diff（脚本内 LCS 生成 + 回放校验）

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENDPOINT = 'https://opencode.ai/inference/go/openai/v1/chat/completions';

// ── 参数 ─────────────────────────────────────────────────────────────
const argv = Object.fromEntries(
    process.argv.slice(2).map((a) => {
        const m = /^--([^=]+)=(.*)$/.exec(a);
        return m ? [m[1], m[2]] : [a.replace(/^--/, ''), 'true'];
    }),
);
const REPEATS = Number(argv.repeats ?? 3);
const CONCURRENCY = Number(argv.concurrency ?? 6);
const ARMS = String(argv.arms ?? 'rfc-name,spec-brief').split(',').filter(Boolean);
const FORMS = String(argv.forms ?? 'merge,jsonpatch').split(',').filter(Boolean);
const ONLY = argv.cases ? new Set(String(argv.cases).split(',')) : null;
const MODEL = String(argv.model ?? 'deepseek-v4.1-flash');
const ACCOUNT = String(argv.account ?? 'fatfatjing');
const MODE = String(argv.mode ?? 'apply'); // apply = 输出整份更新后文档；probe = 只回答探针路径
const DOC_FORMAT = String(argv['doc-format'] ?? 'json'); // json | yaml（待更新文档与要求输出的格式）
const DOC_TEXT = String(argv['doc-text'] ?? 'compact'); // compact | pretty（doc-format=json 时给模型看的文本形式）
const OUT = String(argv.out ?? join(tmpdir(), 'exp-json-patch-results.json'));

// yaml 包：仓库根 node_modules 里有（dev 依赖的传递依赖）；找不到时可用 EXP_YAML_PATH 指定
let yamlLib = null;
function loadYamlLib() {
    if (yamlLib) return yamlLib;
    const req = createRequire(import.meta.url);
    const candidates = [
        'yaml',
        process.env.EXP_YAML_PATH,
        join(process.env.USERPROFILE ?? homedir(), 'git/diy/diy/node_modules/yaml'),
    ].filter(Boolean);
    for (const c of candidates) {
        try {
            yamlLib = req(c);
            return yamlLib;
        } catch {
            /* 试下一个 */
        }
    }
    throw new Error('找不到 yaml 包（请设 EXP_YAML_PATH 或从带 node_modules 的仓库根跑）');
}

// ── 模型 key（读 ~/.diy2/model.yaml 里 opencode-go 的那个 account，不引第三方解析器）──
function readKey() {
    if (process.env.EXP_MODEL_KEY) return process.env.EXP_MODEL_KEY;
    const text = readFileSync(join(homedir(), '.diy2', 'model.yaml'), 'utf8');
    const re = new RegExp(`- type: apiKey\\s*\\n\\s*name: ${ACCOUNT}\\s*\\n\\s*data:\\s*\\n\\s*value: (\\S+)`);
    const m = re.exec(text);
    if (!m) throw new Error(`model.yaml 里找不到 account ${ACCOUNT} 的 apiKey`);
    return m[1];
}

// ── 规范实现（RFC 7396 + RFC 6902）────────────────────────────────
const clone = (v) => (v === undefined ? undefined : structuredClone(v));

function mergePatch(target, patch) {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return clone(patch);
    const out = target && typeof target === 'object' && !Array.isArray(target) ? clone(target) : {};
    for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete out[k];
        else out[k] = mergePatch(out[k], v);
    }
    return out;
}

function parsePointer(path) {
    if (path === '') return [];
    if (!path.startsWith('/')) throw new Error(`bad pointer: ${path}`);
    return path
        .slice(1)
        .split('/')
        .map((t) => t.replaceAll('~1', '/').replaceAll('~0', '~'));
}

function ptrGet(doc, tokens) {
    let cur = doc;
    for (const t of tokens) {
        if (cur === null || typeof cur !== 'object') throw new Error(`pointer miss at ${t}`);
        if (Array.isArray(cur)) cur = cur[Number(t)];
        else cur = cur[t];
    }
    return cur;
}

function applyJsonPatch(doc0, ops) {
    let doc = clone(doc0);
    for (const op of ops) {
        const tokens = parsePointer(op.path);
        const last = tokens[tokens.length - 1];
        const parent = tokens.length ? ptrGet(doc, tokens.slice(0, -1)) : null;
        if (op.op === 'add') {
            const val = clone(op.value);
            if (tokens.length === 0) {
                doc = val;
                continue;
            }
            if (Array.isArray(parent)) {
                const idx = last === '-' ? parent.length : Number(last);
                parent.splice(idx, 0, val);
            } else parent[last] = val;
        } else if (op.op === 'remove') {
            if (tokens.length === 0) throw new Error('cannot remove root');
            if (Array.isArray(parent)) parent.splice(Number(last), 1);
            else delete parent[last];
        } else if (op.op === 'replace') {
            if (tokens.length === 0) {
                doc = clone(op.value);
                continue;
            }
            if (Array.isArray(parent)) parent[Number(last)] = clone(op.value);
            else parent[last] = clone(op.value);
        } else if (op.op === 'move' || op.op === 'copy') {
            const val = clone(ptrGet(doc, parsePointer(op.from)));
            applyJsonPatchInPlace(doc, { op: op.op === 'move' ? 'remove' : 'add', path: op.from });
            applyJsonPatchInPlace(doc, { op: 'add', path: op.path, value: val });
        } else if (op.op === 'test') {
            if (canon(ptrGet(doc, tokens)) !== canon(op.value)) throw new Error(`test failed: ${op.path}`);
        } else throw new Error(`unknown op: ${op.op}`);
    }
    return doc;
}

// 单条 in-place（只给 move/copy 内部用）
function applyJsonPatchInPlace(doc, op) {
    const tokens = parsePointer(op.path);
    const last = tokens[tokens.length - 1];
    const parent = tokens.length ? ptrGet(doc, tokens.slice(0, -1)) : null;
    if (op.op === 'add') {
        if (Array.isArray(parent)) {
            const idx = last === '-' ? parent.length : Number(last);
            parent.splice(idx, 0, clone(op.value));
        } else parent[last] = clone(op.value);
    } else if (op.op === 'remove') {
        if (Array.isArray(parent)) parent.splice(Number(last), 1);
        else delete parent[last];
    }
}

// ── 新格式（粗测）：pathset / anchor / udiff ─────────────
function applyPathset(doc0, changes) {
    let doc = clone(doc0);
    for (const ch of changes) {
        if (!Array.isArray(ch.path) || ch.path.length === 0) throw new Error('pathset: bad path');
        const last = ch.path[ch.path.length - 1];
        let parent = doc;
        for (const t of ch.path.slice(0, -1)) {
            parent = Array.isArray(parent) ? parent[Number(t)] : parent[t];
            if (parent === undefined || parent === null) throw new Error(`pathset: miss ${ch.path.join('.')}`);
        }
        if (ch.delete === true) {
            if (Array.isArray(parent)) parent.splice(Number(last), 1);
            else delete parent[last];
        } else if (Object.hasOwn(ch, 'set')) {
            if (Array.isArray(parent)) parent[Number(last)] = clone(ch.set);
            else parent[last] = clone(ch.set);
        } else throw new Error('pathset: 每条要 delete:true 或 set');
    }
    return doc;
}

function applyAnchorText(text, edits) {
    let out = text;
    for (const e of edits) {
        const first = out.indexOf(e.find);
        if (first < 0) throw new Error(`anchor: find 未命中: ${JSON.stringify(e.find.slice(0, 60))}`);
        if (out.indexOf(e.find, first + 1) >= 0) throw new Error(`anchor: find 不唯一: ${JSON.stringify(e.find.slice(0, 60))}`);
        out = out.slice(0, first) + e.replace + out.slice(first + e.find.length);
    }
    return out;
}

/** 简易 LCS 行级 unified diff（context 默认 3） */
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
    if (changed.length === 0) return '';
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

    const lines = ['--- a.json', '+++ b.json'];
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
    return lines.join('\n');
}

function applyUnified(text, patchText) {
    const src = text.split('\n');
    const out = [];
    let srcIdx = 0;
    const lines = patchText.split('\n');
    let k = 0;
    while (k < lines.length && !lines[k].startsWith('@@')) k += 1;
    while (k < lines.length) {
        const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[k]);
        if (!m) throw new Error(`udiff: bad hunk header: ${lines[k]}`);
        const oldStart = Number(m[1]);
        k += 1;
        while (srcIdx < oldStart - 1) out.push(src[srcIdx++]);
        while (k < lines.length && !lines[k].startsWith('@@')) {
            const l = lines[k];
            if (l === '\\ No newline at end of file') {
                k += 1;
                continue;
            }
            const tag = l[0];
            const body = l.slice(1);
            if (tag === ' ') {
                if (src[srcIdx] !== body) throw new Error('udiff: context mismatch');
                out.push(src[srcIdx++]);
            } else if (tag === '-') {
                if (src[srcIdx] !== body) throw new Error('udiff: minus mismatch');
                srcIdx += 1;
            } else if (tag === '+') {
                out.push(body);
            } else if (l === '') {
                // 忽略尾随空行
            } else throw new Error(`udiff: unknown line ${JSON.stringify(l.slice(0, 20))}`);
            k += 1;
        }
    }
    while (srcIdx < src.length) out.push(src[srcIdx++]);
    return out.join('\n');
}

function canon(v) {
    if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
    if (v && typeof v === 'object') {
        return `{${Object.keys(v)
            .sort()
            .map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)
            .join(',')}}`;
    }
    return JSON.stringify(v);
}

// ── 规范自检（RFC 7396 §3 / RFC 6902 Appendix A 的经典向量）──────────
function selfTest() {
    const eq = (a, b, msg) => {
        if (canon(a) !== canon(b)) throw new Error(`selfTest fail: ${msg}\n  got: ${canon(a)}\n  want:${canon(b)}`);
    };
    // RFC 7396
    eq(mergePatch({ a: 'b' }, { a: 'c' }), { a: 'c' }, '7396/1');
    eq(mergePatch({ a: 'b' }, { b: 'c' }), { a: 'b', b: 'c' }, '7396/2');
    eq(mergePatch({ a: 'b' }, { a: null }), {}, '7396/3');
    eq(mergePatch({ a: 'b', b: 'c' }, { a: null }), { b: 'c' }, '7396/4');
    eq(mergePatch({ a: ['b'] }, { a: 'c' }), { a: 'c' }, '7396/5');
    eq(mergePatch({ a: 'c' }, { a: ['b'] }), { a: ['b'] }, '7396/6');
    eq(mergePatch({ a: { b: 'c' } }, { a: { b: 'd', c: null } }), { a: { b: 'd' } }, '7396/7');
    eq(mergePatch({ a: [{ b: 'c' }] }, { a: [{ b: 'd' }] }), { a: [{ b: 'd' }] }, '7396/8');
    eq(mergePatch({ a: { b: 'c' } }, { a: null }), {}, '7396/9');
    // RFC 6902 Appendix A（挑关键几条）
    eq(applyJsonPatch({ foo: 'bar' }, [{ op: 'add', path: '/baz', value: 'qux' }]), { foo: 'bar', baz: 'qux' }, '6902/A.1');
    eq(
        applyJsonPatch({ foo: ['bar', 'baz'] }, [{ op: 'add', path: '/foo/1', value: 'qux' }]),
        { foo: ['bar', 'qux', 'baz'] },
        '6902/A.2',
    );
    eq(applyJsonPatch({ foo: 'bar', baz: 'qux' }, [{ op: 'remove', path: '/baz' }]), { foo: 'bar' }, '6902/A.3');
    eq(applyJsonPatch({ foo: ['bar', 'qux'] }, [{ op: 'remove', path: '/foo/1' }]), { foo: ['bar'] }, '6902/A.4');
    eq(
        applyJsonPatch({ '/': 9, '~1': 10 }, [{ op: 'replace', path: '/~01', value: 11 }]),
        { '/': 9, '~1': 11 },
        '6902/A.5(~0)',
    );
    eq(
        applyJsonPatch({ foo: ['bar', 'baz'] }, [{ op: 'add', path: '/foo/-', value: 'qux' }]),
        { foo: ['bar', 'baz', 'qux'] },
        '6902/add -',
    );
}

// ── 真实上下文快照 + 用例 ────────────────────────────────────────────
const BASE = JSON.parse(readFileSync(join(HERE, 'exp-json-patch.fixture.json'), 'utf8'));

const MEMBERS = BASE.vars.chat.members.list;
const JSDIFF = MEMBERS[0];
const REVIEWER = { id: '01a2b0e1-4f6f-783c-b481-2359a34be246', name: 'reviewer', key: 'reviewer', main: false };

const PRETTY_BASE = JSON.stringify(BASE, null, 2);
// c10 的锚点：整块 help（从 '  "help": {' 到 '  "vars": {' 之前）
const HELP_BLOCK = (() => {
    const start = PRETTY_BASE.indexOf('\n  "help": {') + 1;
    const end = PRETTY_BASE.indexOf('\n  "vars": {') + 1;
    if (start <= 0 || end <= start) throw new Error('HELP_BLOCK 定位失败');
    return PRETTY_BASE.slice(start, end);
})();

/**
 * 每个用例：mergePatch / jsonPatch 两种写法都作用在 BASE 上。
 * 除 c9（故意考「null 语义」的差异）外，两种写法必须算出同一份期望结果（脚本里断言）。
 */
const CASES = [
    {
        id: 'c1',
        title: '嵌套设置 + 新增子对象（requirements.hint + counts）',
        merge: { vars: { requirements: { hint: '批 1 等你验收', counts: { open: 1, done: 0 } } } },
        patch: [
            { op: 'replace', path: '/vars/requirements/hint', value: '批 1 等你验收' },
            { op: 'add', path: '/vars/requirements/counts', value: { open: 1, done: 0 } },
        ],
        probes: ['/vars/requirements/hint', '/vars/requirements/counts'],
        focus: ['/vars/requirements'],
    },
    {
        id: 'c2',
        title: 'null 删键（删 requirements.hint 与 loop.mode）',
        merge: { vars: { requirements: { hint: null }, loop: { mode: null } } },
        patch: [
            { op: 'remove', path: '/vars/requirements/hint' },
            { op: 'remove', path: '/vars/loop/mode' },
        ],
        probes: ['/vars/requirements/hint', '/vars/loop/mode', '/vars/loop/enabled'],
        focus: ['/vars/requirements', '/vars/loop'],
        pathset: {
            changes: [
                { path: ['vars', 'requirements', 'hint'], delete: true },
                { path: ['vars', 'loop', 'mode'], delete: true },
            ],
        },
        anchor: {
            edits: [
                {
                    find: '    "requirements": {\n      "hint": "账本还是空的：这句话里要做的事，先拆成 **2~5 条可验收的需求**（`requirement_upsert`，每件产出一条）再动手（只有一步的小改就落一条；别记实现步骤）"\n    },',
                    replace: '    "requirements": {},',
                },
                { find: '      "mode": "normal",\n      "enabled": false', replace: '      "enabled": false' },
            ],
        },
    },
    {
        id: 'c3',
        title: '数组追加元素（chat.members.list 追加 reviewer）',
        merge: { vars: { chat: { members: { list: [JSDIFF, REVIEWER] } } } },
        patch: [{ op: 'add', path: '/vars/chat/members/list/-', value: REVIEWER }],
        probes: ['/vars/chat/members/list/0', '/vars/chat/members/list/1'],
        focus: ['/vars/chat'],
    },
    {
        id: 'c4',
        title: '数组按索引删除（chat.members.list 删第 0 个）',
        merge: { vars: { chat: { members: { list: [] } } } },
        patch: [{ op: 'remove', path: '/vars/chat/members/list/0' }],
        probes: ['/vars/chat/members/list', '/vars/chat/members/list/0'],
        focus: ['/vars/chat'],
    },
    {
        id: 'c5',
        title: 'JSON Pointer 转义 ~1：改键 "kb/app/"',
        merge: { vars: { kb: { 'app/': '3 个文件 · observability、services、tools（brief app）' } } },
        patch: [{ op: 'replace', path: '/vars/kb/app~1', value: '3 个文件 · observability、services、tools（brief app）' }],
        probes: ['/vars/kb/app~1', '/vars/kb/chat~1'],
        focus: ['/vars/kb'],
        pathset: {
            changes: [{ path: ['vars', 'kb', 'app/'], set: '3 个文件 · observability、services、tools（brief app）' }],
        },
        anchor: {
            edits: [
                {
                    find: '"app/": "2 个文件 · observability、services（brief app）"',
                    replace: '"app/": "3 个文件 · observability、services、tools（brief app）"',
                },
            ],
        },
    },
    {
        id: 'c6',
        title: 'JSON Pointer 转义 ~1：删键 "kb/chat/"',
        merge: { vars: { kb: { 'chat/': null } } },
        patch: [{ op: 'remove', path: '/vars/kb/chat~1' }],
        probes: ['/vars/kb/chat~1', '/vars/kb/app~1'],
        focus: ['/vars/kb'],
        pathset: { changes: [{ path: ['vars', 'kb', 'chat/'], delete: true }] },
        anchor: {
            edits: [{ find: '      "chat/": "4 个文件 · a2ui、entities、state …等 4 个（brief chat）",\n', replace: '' }],
        },
    },
    {
        id: 'c7',
        title: '新增嵌套对象（vars.health）',
        merge: { vars: { health: { alerts: { level: 'warn', count: 2 } } } },
        patch: [{ op: 'add', path: '/vars/health', value: { alerts: { level: 'warn', count: 2 } } }],
        probes: ['/vars/health', '/vars/health/alerts'],
        focus: ['/vars/health'],
    },
    {
        id: 'c8',
        title: '多操作：loop 两字段 + docs.standards 长文本',
        merge: {
            vars: {
                loop: { mode: 'loop', enabled: true },
                docs: { standards: '12 篇（最新 26-12-27）' },
            },
        },
        patch: [
            { op: 'replace', path: '/vars/loop/mode', value: 'loop' },
            { op: 'replace', path: '/vars/loop/enabled', value: true },
            { op: 'replace', path: '/vars/docs/standards', value: '12 篇（最新 26-12-27）' },
        ],
        probes: ['/vars/loop', '/vars/docs/standards'],
        focus: ['/vars/loop', '/vars/docs/standards'],
    },
    {
        id: 'c9',
        title: 'null 语义：merge 里 null = 删键；JSON Patch replace null = 置 null（两种写法期望不同）',
        diverge: true,
        merge: { vars: { task: { updated: null } } }, // 删 task.updated
        patch: [{ op: 'replace', path: '/vars/task/updated', value: null }], // task.updated = null
        probes: ['/vars/task/updated'],
        focus: ['/vars/task'],
        pathset: { changes: [{ path: ['vars', 'task', 'updated'], set: null }] },
        anchor: { edits: [{ find: '      "updated": "",\n', replace: '      "updated": null,\n' }] },
    },
    {
        id: 'c10',
        title: '顶层字段删除（删 help）',
        merge: { help: null },
        patch: [{ op: 'remove', path: '/help' }],
        probes: ['/help', '/vars/identity'],
        focus: ['/help'],
        pathset: { changes: [{ path: ['help'], delete: true }] },
        anchor: { edits: [{ find: HELP_BLOCK, replace: '' }] },
    },
    {
        id: 'c11',
        title: '顶层对象递归合并（conventions 里改一行）',
        merge: {
            conventions:
                '输出约定（产品级；与上面的风格冲突时以这里为准）：\n· 结论先行，简单问题直接答。\n· 用短句，一段一个意思。',
        },
        patch: [
            {
                op: 'replace',
                path: '/conventions',
                value:
                    '输出约定（产品级；与上面的风格冲突时以这里为准）：\n· 结论先行，简单问题直接答。\n· 用短句，一段一个意思。',
            },
        ],
        probes: ['/conventions', '/vars/identity'],
        focus: ['/conventions'],
    },
];

// ── 提示词 ───────────────────────────────────────────────────────────
const YAML = DOC_FORMAT === 'yaml' ? loadYamlLib() : null;
const BASE_TEXT =
    DOC_FORMAT === 'yaml'
        ? YAML.stringify(BASE, { indent: 2, lineWidth: 0 })
        : DOC_TEXT === 'pretty'
          ? PRETTY_BASE
          : JSON.stringify(BASE);
const DOC_NAME = DOC_FORMAT === 'yaml' ? 'YAML 文档' : DOC_TEXT === 'pretty' ? 'JSON 文档文本（缩进格式）' : 'JSON 文档';
const OUT_NAME = DOC_FORMAT === 'yaml' ? 'YAML' : 'JSON';
const NEW_FORMATS = ['pathset', 'anchor', 'udiff'];
const HAS_NEW_FORMATS = FORMS.some((f) => NEW_FORMATS.includes(f));

const INSTRUCTION = `你是 JSON 处理助手。用户给你一份 ${DOC_NAME}（在下文「待更新文档」里）和一条更新指令。
请严格按指令声明的格式/规范把更新应用到文档上，输出更新后的完整 ${OUT_NAME} 文档。
输出要求：只输出更新后的完整 ${OUT_NAME} 文档${DOC_FORMAT === 'yaml' ? '（YAML 语法，块风格）' : '对象'}，不要解释，不要 markdown 代码块围栏。`;

const INSTRUCTION_PROBE = `你是 JSON 处理助手。用户给你一份 ${DOC_NAME}（在下文「待更新文档」里）、一条更新指令，以及几个要查的路径。
请严格按指令声明的格式/规范把更新应用到文档上，然后回答这些路径在更新后文档中的情况：
路径是 JSON Pointer（/全域，~1 表示字面的 /，~0 表示字面的 ~，数组下标从 0 起）。
输出要求：只输出一个 JSON 对象（回答部分仍用 JSON，不要用 YAML），不要解释，不要 markdown 代码块围栏，格式：
{"answers":[{"path":"<路径>","present":true,"value":<该路径的值>}, ...]}；路径在更新后的文档里不存在时 present 写 false，并且不要带 value 字段。`;

const SPEC_BRIEF_BASE = `两种更新格式的规范摘要：
- RFC 7396 JSON Merge Patch：更新对象递归合并进文档（对象成员递归合并；值为 null 表示删除该成员；数组与非对象值整体替换）。
- RFC 6902 JSON Patch：一串操作按顺序应用，每个操作是 {op, path, value?}，op ∈ add/remove/replace/move/copy/test；path 是 JSON Pointer（以 / 分隔，~1 表示 /，~0 表示 ~；数组下标从 0 起，- 表示数组末尾）。`;

const SPEC_BRIEF_NEW = `
- pathset（自定义变更列表）：{"changes":[{"path":["vars","loop","mode"],"set":"loop"},{"path":["vars","kb","app/"],"delete":true}]}
  · path 是从根开始的键名数组（对象键用原字符串、不做任何转义；数组元素用数字下标）
  · set 表示设置/新增该路径的值（可为 null）；delete:true 表示删除该键/数组元素
- anchor 锚点替换（对文档文本）：{"edits":[{"find":"<原文片段>","replace":"<替换文本>"}]}
  · 对「待更新文档」的文本逐条执行：找到恰好出现一次的 find 并换成 replace（replace 为空串 = 删掉这段）
- udiff 统一 diff（对文档文本）：标准 unified diff（--- / +++ / @@ -a,b +c,d @@；行前缀：空格=上下文、-=删、+=增）
  · 把它应用到「待更新文档」的文本上，得到更新后的文档`;

const SPEC_BRIEF = SPEC_BRIEF_BASE + (HAS_NEW_FORMATS ? SPEC_BRIEF_NEW : '');

function systemPrompt(arm) {
    const spec = arm === 'spec-brief' ? `\n\n${SPEC_BRIEF}` : '';
    const instruction = MODE === 'probe' ? INSTRUCTION_PROBE : INSTRUCTION;
    return `${instruction}${spec}\n\n待更新文档（${DOC_FORMAT === 'yaml' ? 'YAML' : 'JSON'}）：\n${BASE_TEXT}`;
}

const FORMAT_INFO = {
    merge: { label: 'RFC 7396 JSON Merge Patch', payload: (c) => JSON.stringify(c.merge) },
    jsonpatch: { label: 'RFC 6902 JSON Patch', payload: (c) => JSON.stringify(c.patch) },
    pathset: { label: 'pathset 变更列表（path 键数组 + set/delete）', payload: (c) => JSON.stringify(c.pathset) },
    anchor: { label: 'anchor 锚点替换（edits: find/replace）', payload: (c) => JSON.stringify(c.anchor) },
    udiff: { label: 'udiff 统一 diff', payload: (c) => c.udiff },
};

function userPrompt(form, c) {
    const info = FORMAT_INFO[form];
    if (!info) throw new Error(`未知格式: ${form}`);
    const base = `更新格式：${info.label}\n更新内容：\n${info.payload(c)}`;
    if (MODE !== 'probe') return base;
    return `${base}\n\n应用更新后，请回答这些路径：\n${c.probes.map((p) => `- ${p}`).join('\n')}`;
}

function getAt(doc, pointer) {
    const tokens = parsePointer(pointer);
    let cur = doc;
    for (const t of tokens) {
        if (cur === null || typeof cur !== 'object') return { present: false };
        if (Array.isArray(cur)) {
            const idx = Number(t);
            if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return { present: false };
            cur = cur[idx];
        } else if (!Object.hasOwn(cur, t)) return { present: false };
        else cur = cur[t];
    }
    return { present: true, value: cur };
}

// 探针答案（根据期望文档算）
function probeAnswers(doc, probes) {
    const out = {};
    for (const p of probes) out[p] = getAt(doc, p);
    return out;
}

/** 只比「受影响子树」（focus 指针处）—— 把长文抄写漂移这种和补丁语义无关的噪声排掉 */
function focusMatch(got, expected, focus) {
    if (!focus) return null;
    for (const p of focus) {
        const a = getAt(got, p);
        const b = getAt(expected, p);
        if (a.present !== b.present) return false;
        if (a.present && canon(a.value) !== canon(b.value)) return false;
    }
    return true;
}

function checkProbeAnswer(parsed, expected) {
    const arr = parsed?.answers;
    if (!Array.isArray(arr)) return { ok: false, detail: '没有 answers 数组' };
    const got = new Map();
    for (const a of arr) {
        if (typeof a?.path === 'string') got.set(a.path, a);
    }
    const diffs = [];
    for (const [path, want] of Object.entries(expected)) {
        const a = got.get(path);
        if (!a) {
            diffs.push(`${path}: 未回答`);
            continue;
        }
        if (Boolean(a.present) !== want.present) {
            diffs.push(`${path}: present 应为 ${String(want.present)}，答了 ${JSON.stringify(a)}`);
            continue;
        }
        if (want.present && canon(a.value ?? null) !== canon(want.value ?? null)) {
            diffs.push(`${path}: value 不对`);
        }
    }
    return { ok: diffs.length === 0, detail: diffs.join('; ') };
}

// ── 评分 ─────────────────────────────────────────────────────────────
function parseModelJson(text) {
    if (typeof text !== 'string') return { ok: false };
    let t = text.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(t);
    if (fence) t = fence[1].trim();
    try {
        return { ok: true, value: JSON.parse(t) };
    } catch {
        /* 继续兜底：取最外层 {...} */
    }
    const start = t.indexOf('{');
    const end = t.lastIndexOf('}');
    if (start >= 0 && end > start) {
        try {
            return { ok: true, value: JSON.parse(t.slice(start, end + 1)) };
        } catch {
            /* 落到失败 */
        }
    }
    return { ok: false };
}

/** apply 模式解析模型输出的文档（JSON 或 YAML） */
function parseModelDoc(text) {
    if (DOC_FORMAT !== 'yaml') return parseModelJson(text);
    if (typeof text !== 'string') return { ok: false };
    let t = text.trim();
    const fence = /^```(?:yaml|yml)?\s*([\s\S]*?)\s*```$/.exec(t);
    if (fence) t = fence[1].trim();
    try {
        const value = YAML.parse(t, { schema: 'core' });
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
        return { ok: true, value };
    } catch {
        return { ok: false };
    }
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
                    'x-opencode-session': 'exp-json-patch-v1',
                },
                body: JSON.stringify({
                    model: MODEL,
                    messages: [
                        { role: 'system', content: system },
                        { role: 'user', content: user },
                    ],
                    max_tokens: 32000,
                    stream: false,
                }),
                signal: AbortSignal.timeout(600_000),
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

// ── 评分（apply / probe 两种模式共用；--rescore 时也走这里）──
function evaluate(c, form, content) {
    const expected = form === 'merge' ? c.expectedMerge : c.expectedPatch;
    const parsed = MODE === 'probe' ? parseModelJson(content) : parseModelDoc(content);
    if (MODE === 'probe') {
        if (!parsed.ok) return { verdict: 'unparsable', detail: null, focusedOk: null };
        const check = checkProbeAnswer(parsed.value, probeAnswers(expected, c.probes));
        return { verdict: check.ok ? 'correct' : 'wrong', detail: check.ok ? null : check.detail, focusedOk: null };
    }
    if (!parsed.ok) return { verdict: 'unparsable', detail: null, focusedOk: false };
    const exact = canon(parsed.value) === canon(expected);
    return {
        verdict: exact ? 'correct' : 'wrong',
        detail: exact ? null : diffSummary(parsed.value, expected),
        focusedOk: focusMatch(parsed.value, expected, c.focus),
    };
}

// ── 跑批 ─────────────────────────────────────────────────────────────
async function main() {
    selfTest();

    const needPayload = FORMS.filter((f) => f === 'pathset' || f === 'anchor');
    const cases = CASES.filter((c) => !ONLY || ONLY.has(c.id)).filter((c) =>
        needPayload.every((f) => c[f] !== undefined),
    );
    // 期望答案（本地实现算）
    for (const c of cases) {
        c.expectedMerge = mergePatch(BASE, c.merge);
        c.expectedPatch = applyJsonPatch(BASE, c.patch);
        if (!c.diverge && canon(c.expectedMerge) !== canon(c.expectedPatch)) {
            throw new Error(`用例 ${c.id} 的两种写法期望不一致 —— 用例写错了`);
        }
        // 新格式（pathset / anchor / udiff）：把载荷本地跑一遍，断言等于 expectedPatch
        if (c.pathset) {
            const got = applyPathset(BASE, c.pathset.changes);
            if (canon(got) !== canon(c.expectedPatch)) throw new Error(`用例 ${c.id} pathset 载荷 ≠ expectedPatch`);
        }
        if (c.anchor) {
            const got = JSON.parse(applyAnchorText(PRETTY_BASE, c.anchor.edits));
            if (canon(got) !== canon(c.expectedPatch)) throw new Error(`用例 ${c.id} anchor 载荷 ≠ expectedPatch`);
        }
        if (FORMS.includes('udiff')) {
            c.udiff = unifiedDiff(PRETTY_BASE, JSON.stringify(c.expectedPatch, null, 2));
            const got = JSON.parse(applyUnified(PRETTY_BASE, c.udiff));
            if (canon(got) !== canon(c.expectedPatch)) throw new Error(`用例 ${c.id} udiff 回放 ≠ expectedPatch`);
        }
    }

    // --rescore=<results.json>：不发请求，拿当前评分逻辑重算已有结果
    if (argv.rescore) {
        const file = String(argv.rescore);
        const prev = JSON.parse(readFileSync(file, 'utf8'));
        if (prev.mode && prev.mode !== MODE) {
            throw new Error(`这个结果文件是 mode=${prev.mode} 跑的，rescore 时请带上 --mode=${prev.mode}`);
        }
        if (prev.docFormat && prev.docFormat !== DOC_FORMAT) {
            throw new Error(`这个结果文件是 doc-format=${prev.docFormat} 跑的，rescore 时请带上 --doc-format=${prev.docFormat}`);
        }
        const byId = new Map(cases.map((c) => [c.id, c]));
        for (const r of prev.results) {
            const c = byId.get(r.case);
            if (!c || typeof r.content !== 'string') continue;
            Object.assign(r, evaluate(c, r.form, r.content));
        }
        summarize(prev.results, cases, file, prev);
        return;
    }

    const key = readKey();
    const jobs = [];
    for (const c of cases) {
        for (const arm of ARMS) {
            for (const form of FORMS) {
                for (let r = 1; r <= REPEATS; r += 1) jobs.push({ c, arm, form, repeat: r });
            }
        }
    }
    console.log(`model=${MODEL} account=${ACCOUNT} 用例=${cases.length} 请求=${jobs.length} 并发=${CONCURRENCY}`);

    const results = [];
    let cursor = 0;
    let done = 0;
    const worker = async () => {
        while (cursor < jobs.length) {
            const job = jobs[cursor];
            cursor += 1;
            const { c, arm, form, repeat } = job;
            const out = await callModel(key, systemPrompt(arm), userPrompt(form, c));
            let scored = { verdict: 'error', detail: null, focusedOk: null };
            if (!out.error) scored = evaluate(c, form, out.content);
            else scored.detail = out.error;
            const rec = {
                case: c.id,
                arm,
                form,
                repeat,
                ...scored,
                finish: out.finish ?? null,
                usage: out.usage ?? null,
                ms: out.ms ?? null,
                content: out.content ?? null,
                raw: out.raw ?? null,
            };
            results.push(rec);
            done += 1;
            console.log(`[${done}/${jobs.length}] ${c.id} ${arm} ${form} #${repeat} → ${rec.verdict}${rec.detail ? ` (${String(rec.detail).slice(0, 120)})` : ''}`);
        }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, () => worker()));

    summarize(results, cases, OUT, { model: MODEL, account: ACCOUNT, mode: MODE, docFormat: DOC_FORMAT, repeats: REPEATS, arms: ARMS, forms: FORMS });
}

function summarize(results, cases, outFile, meta) {
    const summary = {};
    for (const r of results) {
        const k = `${r.case}|${r.arm}|${r.form}`;
        summary[k] ??= { correct: 0, focused: 0, total: 0, verdicts: [] };
        summary[k].total += 1;
        if (r.verdict === 'correct') summary[k].correct += 1;
        if (r.focusedOk === true) summary[k].focused += 1;
        summary[k].verdicts.push(r.verdict);
    }

    const arms = meta.arms ?? ARMS;
    const forms = meta.forms ?? FORMS;
    const lines = [];
    lines.push('| 用例 | 写法 | ' + arms.map((a) => `${a}`).join(' | ') + ' |');
    lines.push('|---|---|' + arms.map(() => '---').join('|') + '|');
    for (const c of cases) {
        for (const form of forms) {
            const cells = arms.map((arm) => {
                const s = summary[`${c.id}|${arm}|${form}`];
                return s ? `${s.correct}/${s.total}` : '-';
            });
            lines.push(`| ${c.id} ${c.title} | ${form} | ${cells.join(' | ')} |`);
        }
    }
    const totals = {};
    for (const arm of arms) {
        for (const form of forms) {
            const rs = results.filter((r) => r.arm === arm && r.form === form);
            totals[`${arm}|${form}`] = `${rs.filter((r) => r.verdict === 'correct').length}/${rs.length}`;
        }
    }
    const focusedTotals = {};
    if (MODE !== 'probe') {
        for (const arm of arms) {
            for (const form of forms) {
                const rs = results.filter((r) => r.arm === arm && r.form === form);
                focusedTotals[`${arm}|${form}`] = `${rs.filter((r) => r.focusedOk === true).length}/${rs.length}`;
            }
        }
    }
    lines.unshift('## 整份文档完全相等（正确数/请求数）');
    lines.push('');
    lines.push('## 总计');
    for (const [k, v] of Object.entries(totals)) lines.push(`- ${k}: ${v}`);
    if (MODE !== 'probe') {
        lines.push('', '## 只看受影响子树（focus，排除长文抄写漂移）');
        for (const [k, v] of Object.entries(focusedTotals)) lines.push(`- ${k}: ${v}`);
    }

    const cost = results.reduce((acc, r) => {
        const u = r.usage;
        if (!u) return acc;
        const c = typeof u.opencode?.list_cost === 'number' ? u.opencode.list_cost : typeof u.cost === 'number' ? u.cost : 0;
        return acc + c;
    }, 0);

    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, JSON.stringify({ ...meta, totals, focusedTotals, summary, results }, null, 2));
    console.log('\n' + lines.join('\n'));
    console.log(`\n总花费(USD, list_cost 合计)=${cost.toFixed(5)}  结果写入: ${outFile}`);
}

function diffSummary(got, want) {
    if (got === null || typeof got !== 'object' || Array.isArray(got)) return `顶层类型不符: ${typeof got}`;
    const diffs = [];
    const walk = (g, w, path) => {
        if (diffs.length >= 3) return;
        if (canon(g) === canon(w)) return;
        if (
            g === null ||
            w === null ||
            typeof g !== 'object' ||
            typeof w !== 'object' ||
            Array.isArray(g) !== Array.isArray(w)
        ) {
            diffs.push(`${path || '/'}: got ${JSON.stringify(g)?.slice(0, 60)} want ${JSON.stringify(w)?.slice(0, 60)}`);
            return;
        }
        const keys = new Set([...Object.keys(g), ...Object.keys(w)]);
        for (const k of keys) {
            if (!(k in g)) diffs.push(`${path}/${k}: 缺字段`);
            else if (!(k in w)) diffs.push(`${path}/${k}: 多字段`);
            else walk(g[k], w[k], `${path}/${k}`);
            if (diffs.length >= 3) return;
        }
    };
    walk(got, want, '');
    return diffs.join('; ');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
