#!/usr/bin/env node
// scripts/check-kb.mjs —— 知识库不陈旧护栏（#144 批 2 u10；接 ./sha.sh check）
//
// 三条判据（只扫仓内项目库 `.diy/knowledge`；设备库可 `--root ~/.diy/knowledge` 手动跑）：
//
//   G1 INDEX 对齐：`INDEX.md` 的条目行 = 实际 md 文件（缺行 / 幽灵行 = 漂）；
//   G2 出处悬空：整行的「（见 <sha>:<path>:<line>）」里 path 必须存在
//      （只判仓内相对路径；`~/` 与绝对路径属机器本地状态，CI 上没有 ⇒ 跳过）；
//   G3 旧命令词：非历史行里出现 `./diy.sh` 或 diy1 旧子命令（facts/kb/journal/…）
//      —— `diy` 客户端已删（#73）。注意 2026-12-24 起 `diy` 是新的统一命令，
//      它名下的 `web` / `stop` 等是合法命令、不再算旧词；
//      若文件头部标了「历史」或该行明说「旧/已删/不再」则放行。
//
// 用法：node scripts/check-kb.mjs [--root dir] [--list]
// 退出码：0 通过 / 1 有违规。

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_ROOT = join(ROOT, '.diy', 'knowledge');
// `stop` / `web` 已从旧词表移除：2026-12-24 改名后它们是新的统一命令 `diy` 的合法子命令。
const OLD_CMD = /(?:`\.\/diy\.sh`)|\`diy\s+(?:facts|kb|journal|task|agent|job|llmConfig|remote|template|getAppInfo|flow|env|traffic|seed|doctor|instances|ref)\b/;
const HIST_LINE = /旧|已删|已清理|历史|不再|已退役|原 /;

function walkMd(dir) {
    const out = [];
    for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) out.push(...walkMd(p));
        else if (name.endsWith('.md') && name !== 'INDEX.md') out.push(p);
    }
    return out;
}

export function check(root) {
    const errors = [];
    const files = walkMd(root);
    const relSet = new Set(files.map((f) => relative(root, f).split('\\').join('/')));

    // G1：INDEX 对齐（没有 INDEX 的库跳过）
    const index = join(root, 'INDEX.md');
    if (existsSync(index)) {
        const text = readFileSync(index, 'utf8');
        let cur = null;
        const listed = new Set();
        for (const line of text.split('\n')) {
            const h = /^## (.+?)\/\s*$/.exec(line);
            if (h !== null) {
                cur = h[1];
                continue;
            }
            const m = /^- `([^`]+)` —/.exec(line);
            if (m !== null && cur !== null) listed.add(`${cur}/${m[1]}`);
        }
        for (const f of relSet) if (!listed.has(f)) errors.push(`G1 INDEX 缺行：${f}（重跑 writeIndex 重生成）`);
        for (const l of listed) if (!relSet.has(l)) errors.push(`G1 INDEX 幽灵行：${l}（文件不存在）`);
    }

    for (const file of files) {
        const rel = relative(root, file).split('\\').join('/');
        const text = readFileSync(file, 'utf8');
        const histFile = /历史/.test(text.slice(0, 600));
        text.split('\n').forEach((line, i) => {
            const s = line.trim();
            // G2：整行出处
            const m = /^（见 (.+)）$/.exec(s);
            if (m !== null && !m[1].includes(' ') && !m[1].includes('#')) {
                const ref = m[1].replace(/^[0-9a-f]{8}:/, '');
                const path = /:\d+$/.test(ref) ? ref.replace(/:\d+$/, '') : ref;
                // 家目录 / 绝对路径是机器本地状态（CI 上不存在），不判；只判仓内路径
                const local = /^(~|\/|[A-Za-z]:[\\/])/.test(path);
                if (!local && !existsSync(resolve(ROOT, path))) {
                    errors.push(`G2 ${rel}:${i + 1} 出处指向不存在的路径：${path}`);
                }
            }
            if (histFile || HIST_LINE.test(line)) return;
            // G3：旧命令词
            if (OLD_CMD.test(line)) errors.push(`G3 ${rel}:${i + 1} 旧 diy CLI 命令词：${s.slice(0, 80)}`);
        });
    }
    return { errors, files: files.length };
}

function main() {
    const argv = process.argv.slice(2);
    const r = argv.indexOf('--root');
    const root = r >= 0 && argv[r + 1] !== undefined ? resolve(argv[r + 1]) : DEFAULT_ROOT;
    if (!existsSync(root)) {
        console.log(`[check-kb] 跳过：${root} 不存在`);
        process.exit(0);
    }
    const { errors, files } = check(root);
    if (argv.includes('--list')) {
        console.log(`[check-kb] root=${root} files=${files} errors=${errors.length}`);
        for (const e of errors) console.log(`  ✗ ${e}`);
        process.exit(errors.length === 0 ? 0 : 1);
    }
    if (errors.length > 0) {
        for (const e of errors) console.error(`  ✗ ${e}`);
        console.error(`[check-kb] ✗ ${errors.length} 个违规（知识库 ${files} 篇）`);
        process.exit(1);
    }
    console.log(`✓ 知识库无陈旧（${files} 篇 · INDEX/出处/旧命令词）`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
