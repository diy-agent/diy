#!/usr/bin/env node
// scripts/check-sync.mjs — 「node_modules 是否落后于 package-lock.json / 源树」的只读快检。
//
// 为什么需要它：workspace 包改名（如 ##460 全仓统一到 `@diy-agent/` scope）或加依赖后若没重装
// node_modules，症状是**远离根因**的错 —— 例如 `Rolldown failed to resolve import
// "@diy-agent/rpc/electron"`、`Failed to resolve import "remark-gfm"`，人只会去看代码，
// 不会想到去比 package-lock.json 与 node_modules。本脚本把这类「忘了 sync」变成一行结论，
// 由 sha.common.sh 的 ensure_sync 在**根与包级**的 build/check/test/lab 入口前置调用
// （闸门实现只有一份，见 sha.common.sh；以前根与各包各写一份 → 策略/文案两边不同）。
//
// 判据（两条，全部只读、毫秒级）：
//   1. workspace 链接：`package-lock.json` 里 `link: true` 的条目必须在 node_modules 下存在、
//      且指向对应 workspace 目录；反向也查 —— node_modules 里**任何**指进 workspace 目录的
//      软链接都必须是 lock 认可的（多出来的 = 改名残留，如 `node_modules/@diy-agent/rpc`）
//   2. sync 印记：`node_modules/.diy-sync.stamp`（内容 = package-lock.json + 根与各包
//      package.json 的 sha256，`sync-deps` 成功时写入）与当前哈希不符 → lock/manifest 变了
//      但没 sync。**不用**「lock vs node_modules/.package-lock.json 比对」：npm 不装其它平台的
//      可选依赖（实测 101 条假阳，如 `@esbuild/darwin-x64`）
// 曾有判据 3「submodule 未 init」：2026-11-28 vendor/sha 改 git subtree（##44）后删掉 ——
// subtree 的内容在本仓历史里，缺失（浅克隆 / 手工删）由 sha.common.sh 的入口硬门直接拦，
// 不再是「sync 能补的东西」，留在这里只会让 sync 白跑一遍还不一致。
// 另有几条**只提示、不判定**（不影响 build/check，故不计入退出码）：
//   node_modules/electron/{dist,path.txt} 缺失 / dist 是实目录（未共享）—— electron 无
//   postinstall，缺了 `require('electron')` 会落进**无超时下载**（实测静默卡死 3m40s）。
//   修它的是 `scripts/ensure-electron.mjs`（sync-deps 末尾调、不联网），见 AGENTS.md `tool.electron`
//
// 退出码：0 = 已同步 · 1 = 需要 sync · 2 = 脚本自身出错（如 package-lock.json 缺失）
// 用法：
//   node scripts/check-sync.mjs                 人读全量报告（含只提示项）
//   node scripts/check-sync.mjs --quiet         只在「需要 sync」时输出（闸门用，免每次刷屏）
//   node scripts/check-sync.mjs --json          机器读
//   node scripts/check-sync.mjs --fix           清理过期 workspace 链接后退出 0（由 sync-deps 调用：
//                                               `npm i` 只补缺失、**不清改名残留**，实测它会把
//                                               残留的 `node_modules/@diy-agent/rpc` 留着）
//   node scripts/check-sync.mjs --write-stamp   sync 成功后写印记（由 sha.sh sync-deps 调用）
//   node scripts/check-sync.mjs --links-only    只判「node_modules 里的软链有没有指到本仓之外」
//                                               （不查 sync 印记、不报链接缺失；check all 的护栏用）
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 仓根（`scripts/` 的上一级）；`DIY_CHECK_SYNC_ROOT` 只为可测性留的口子（在沙箱树上验判据）
const ROOT = path.resolve(process.env.DIY_CHECK_SYNC_ROOT ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const STAMP_REL = 'node_modules/.diy-sync.stamp';
const ELECTRON_REL = 'node_modules/electron';

const argv = process.argv.slice(2);
const QUIET = argv.includes('--quiet');
const JSON_OUT = argv.includes('--json');
const WRITE_STAMP = argv.includes('--write-stamp');
const FIX = argv.includes('--fix');
const LINKS_ONLY = argv.includes('--links-only');

const abs = (rel) => path.join(ROOT, rel);

function readJson(rel) {
  return JSON.parse(readFileSync(abs(rel), 'utf8'));
}

/** 展开 workspaces 声明（只支持单段 `*`，够用：`pkgs.ts/*`），返回存在 package.json 的目录（排序后） */
function expandWorkspaces(patterns = []) {
  const out = [];
  for (const pat of patterns) {
    let dirs = [''];
    for (const seg of String(pat).replace(/\/$/, '').split('/')) {
      const next = [];
      for (const d of dirs) {
        if (seg === '*') {
          for (const e of readdirSync(abs(d), { withFileTypes: true })) {
            if (e.isDirectory() && !e.name.startsWith('.')) next.push(path.join(d, e.name));
          }
        } else if (existsSync(abs(path.join(d, seg)))) {
          next.push(path.join(d, seg));
        }
      }
      dirs = next;
    }
    out.push(...dirs);
  }
  return out.filter((d) => existsSync(abs(path.join(d, 'package.json')))).sort();
}

/** 印记覆盖的文件：锁文件 + 根与各 workspace 的 manifest（任一变化都意味着要重装） */
function manifestFiles() {
  const files = ['package.json'];
  // 锁文件可能两份并存：bun.lock 是主用的（2026-11-28 起 sync-deps 走 bun install），
  // package-lock.json 留着给 npm 兜底。两个都纳入哈希 —— 任一变就意味着依赖要重装，
  // 只盯一个会让另一条路径改了 lock 却“看起来很同步”。
  for (const lock of ['bun.lock', 'package-lock.json']) if (existsSync(abs(lock))) files.push(lock);
  for (const ws of expandWorkspaces(readJson('package.json').workspaces)) {
    files.push(path.join(ws, 'package.json'));
  }
  return files;
}

function manifestHash() {
  const h = createHash('sha256');
  for (const f of manifestFiles()) {
    h.update(f);
    h.update('\0');
    h.update(existsSync(abs(f)) ? readFileSync(abs(f)) : Buffer.from('<missing>'));
    h.update('\0');
  }
  return h.digest('hex');
}

function readStampHash() {
  try {
    const line = readFileSync(abs(STAMP_REL), 'utf8').split('\n').find((l) => l.startsWith('hash: '));
    return line ? line.slice('hash: '.length).trim() : null;
  } catch {
    return null;
  }
}

/** 软链接解析（悬空链接返回 null，调用方按「过期」处理） */
function realOrNull(p) {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/** node_modules 与其一级 @scope 目录下的软链接（仓根相对、**正斜杠**路径，排序后）
 *
 * 必须用 path.posix.join：package-lock.json 的键恒为正斜杠，而 Windows 上 path.join
 * 产出反斜杠 → `expected.has(link)` 永不命中 → 所有 workspace 链接被误判「改名残留」，
 * 且 `--fix` 会把它们真的删掉（表现为 sync 后仍然「链接缺失」，build 永远过不了闸门）。
 */
function scanLinks() {
  const found = [];
  const entriesOf = (dir) => {
    try {
      return readdirSync(abs(dir), { withFileTypes: true });
    } catch {
      return []; // 新 worktree 还没装 node_modules：没有链接可扫，交由「链接缺失」判据报
    }
  };
  for (const e of entriesOf('node_modules')) {
    if (e.isSymbolicLink()) {
      found.push(path.posix.join('node_modules', e.name));
    } else if (e.isDirectory() && e.name.startsWith('@')) {
      const scope = path.posix.join('node_modules', e.name);
      for (const s of entriesOf(scope)) {
        if (s.isSymbolicLink()) found.push(path.posix.join(scope, s.name));
      }
    }
  }
  return found.sort();
}

/** 判据 1：workspace 链接 */
function checkLinks(lock, wsRealPaths, wsAbsPaths) {
  const issues = [];
  const expected = new Map(); // node_modules/@scope/name -> 目标目录（仓根相对）
  for (const [p, v] of Object.entries(lock.packages ?? {})) {
    if (v?.link && p.startsWith('node_modules/')) expected.set(p, v.resolved ?? '');
  }
  for (const [link, targetRel] of expected) {
    let st;
    try {
      st = lstatSync(abs(link));
    } catch {
      issues.push({ kind: 'link-missing', link, target: targetRel });
      continue;
    }
    if (!st.isSymbolicLink()) {
      issues.push({ kind: 'link-not-symlink', link, target: targetRel });
      continue;
    }
    const want = realOrNull(abs(targetRel));
    const got = realOrNull(abs(link));
    if (got === null || got !== want) {
      issues.push({ kind: 'link-wrong-target', link, target: targetRel, actual: got ? path.relative(ROOT, got) : '(悬空)' });
    }
  }

  // 反向：多出来的、指进 workspace 的链接 = 改名 / 移包残留（如 node_modules/@diy-agent/rpc）
  for (const link of scanLinks()) {
    if (expected.has(link)) continue;
    const real = realOrNull(abs(link));
    if (real !== null && wsRealPaths.has(real)) {
      issues.push({ kind: 'link-stale', link, actual: path.relative(ROOT, real) });
      continue;
    }
    // 悬空链接：目标已不存在 ⇒ 必然是移包/改名残留，**不再看它“曾否指向 workspace”**。
    // 原先按 `wsAbsPaths.has(target)` 判，而迁出的包（##501 把 diy-dev 迁出主仓）已经不在
    // 当前 workspace 列表里 ⇒ 这条悬空链接被漏掉 ⇒ `npm install` 报
    // `EMISSINGTARGET: "pkgs.ts/diy-dev" is referenced by node_modules/@diy-agent/dev` ⇒ build 直接失败。
    // node_modules 里的悬空链接没有任何合法用途。
    let raw;
    try {
      raw = readlinkSync(abs(link));
    } catch {
      continue;
    }
    issues.push({ kind: 'link-stale', link, actual: `${raw}（悬空：目标不存在）` });
  }
  return issues;
}

/** 判据 2：sync 印记 */
function checkStamp() {
  const want = manifestHash();
  const got = readStampHash();
  if (got === null) {
    return { issues: [{ kind: 'stamp-missing', detail: `${STAMP_REL} 不存在（本 worktree 从未跑过 sync）` }], hash: want };
  }
  if (got !== want) {
    return { issues: [{ kind: 'stamp-stale', detail: `${STAMP_REL} 落后于当前 package-lock.json / package.json` }], hash: want };
  }
  return { issues: [], hash: want };
}

/**
 * 只提示项：electron 二进制布局（修它的唯一入口是 scripts/ensure-electron.mjs，见文件头）。
 * dist 在软链上 = 已收进全机 store；实目录 = 每个 worktree 各占一份（~300MB），可去重。
 */
function collectWarnings() {
  const warnings = [];
  const pkg = abs(ELECTRON_REL);
  if (!existsSync(pkg)) return warnings;
  const dist = abs(`${ELECTRON_REL}/dist`);
  if (!existsSync(dist)) {
    warnings.push(`${ELECTRON_REL}/dist 缺失 → 起 Electron 会落进**无超时下载**（静默卡死）。补：node scripts/ensure-electron.mjs（./sha.sh sync 会自动跑，不联网）`);
  } else if (!existsSync(abs(`${ELECTRON_REL}/path.txt`))) {
    warnings.push(`${ELECTRON_REL}/path.txt 缺失 → 光有 dist 不够，getElectronPath() 取不到可执行名，仍会走无超时下载 → node scripts/ensure-electron.mjs`);
  } else if (process.env.DIY_ELECTRON_SHARED !== '0' && !lstatSync(dist).isSymbolicLink()) {
    warnings.push(`${ELECTRON_REL}/dist 是实目录（每个 worktree 各占 ~300MB）→ node scripts/ensure-electron.mjs 收成共享软链（DIY_ELECTRON_SHARED=0 可关）`);
  }
  return warnings;
}

// ── main ──────────────────────────────────────────────────────────────────────
if (WRITE_STAMP) {
  const hash = manifestHash();
  // 本地时区 + 偏移（rule#datetime）；脚本跑在依赖安装前，不能 import @diy-agent/time，就地拼
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const offset = `${off < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(off) / 60))}${pad(Math.abs(off) % 60)}`;
  const at = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}${offset}`;
  writeFileSync(abs(STAMP_REL), `# 由 ./sha.sh sync-deps 写入；内容 = package-lock.json + 根/各包 package.json 的 sha256\nhash: ${hash}\nat: ${at}\n`);
  if (!QUIET && !JSON_OUT) console.log(`[check-sync] 已记录 sync 印记（${STAMP_REL}，hash ${hash.slice(0, 8)}）`);
  process.exit(0);
}

let lock;
try {
  lock = readJson('package-lock.json');
} catch (e) {
  console.error(`[check-sync] 读不到 package-lock.json（${ROOT}）：${e.message}`);
  process.exit(2);
}

const wsDirs = expandWorkspaces(readJson('package.json').workspaces);
const wsRealPaths = new Set(wsDirs.map((d) => realOrNull(abs(d))).filter((p) => p !== null));
const wsAbsPaths = new Set(wsDirs.map((d) => abs(d)));

const issues = [...checkLinks(lock, wsRealPaths, wsAbsPaths)];
const stamp = checkStamp();
issues.push(...stamp.issues);
const warnings = collectWarnings();
const synced = issues.length === 0;

// --links-only：只判「node_modules 里的软链接有没有指到本仓之外 / 指错 / 残留」，
// 不查 sync 印记、不报「链接缺失」（还没装依赖的新 worktree 不该因此失败）。
// 用途：`check all` 的护栏 —— 禁止把依赖软链到别的 worktree（2026-12-11 用户裁：
// 别的 worktree 一删链接就悬空，tsc / vitest 静默读到另一份代码）。
if (LINKS_ONLY) {
  const foreign = issues.filter((i) => i.kind === 'link-wrong-target' || i.kind === 'link-stale');
  if (foreign.length === 0) {
    if (!QUIET) console.log('[check-sync] ✅ node_modules 链接都指向本仓');
    process.exit(0);
  }
  console.log('[check-sync] node_modules 里有指向本仓之外（或悬空）的软链接：');
  for (const i of foreign) {
    const detail =
      i.kind === 'link-wrong-target'
        ? `指错：${i.link} → ${i.actual}（应为 ${i.target}）`
        : `过期：${i.link} → ${i.actual}`;
    console.log(`  ✗ ${detail}`);
  }
  console.log('[check-sync] 处置：在**本仓** rm -rf node_modules && ./sha.sh sync（不要 ln -s / npm link 到别的 worktree）');
  process.exit(1);
}

// --fix：只清理「lock 不认可的、指进 workspace 目录的软链接」（改名 / 移包残留），
// 其它一概不碰（不动实目录、不碰真实包），清完即退出 0 —— 由 sha.sh sync-deps 在 npm i 之后调用。
if (FIX) {
  const removed = [];
  for (const i of issues) {
    if (i.kind !== 'link-stale') continue;
    unlinkSync(abs(i.link));
    removed.push(i.link);
  }
  if (removed.length > 0 && !QUIET) {
    for (const link of removed) console.log(`[check-sync] 已清理过期链接：${link}`);
  }
  process.exit(0);
}

if (JSON_OUT) {
  console.log(JSON.stringify({ synced, root: ROOT, hash: stamp.hash, issues, warnings }, null, 2));
  process.exit(synced ? 0 : 1);
}

const describe = (i) => {
  switch (i.kind) {
    case 'link-missing':
      return `workspace 链接缺失：${i.link} → ${i.target}（node_modules 里没有它，import "${i.link.replace(/^node_modules\//, '')}" 解析不到）`;
    case 'link-not-symlink':
      return `workspace 链接被实目录占位：${i.link}（应为指向 ${i.target} 的软链接 —— 删掉该目录再 sync）`;
    case 'link-wrong-target':
      return `workspace 链接指错：${i.link} → ${i.actual}（应为 ${i.target}）`;
    case 'link-stale':
      return `workspace 链接过期：${i.link} → ${i.actual}（package-lock.json 里没有这条，通常是改名残留）`;
    case 'stamp-missing':
    case 'stamp-stale':
      return `同步印记过期：${i.detail}`;
    default:
      return `${i.kind}: ${JSON.stringify(i)}`;
  }
};

if (!synced) {
  console.log(`[check-sync] node_modules 落后于 package-lock.json / 源树 → 需要 sync`);
  for (const i of issues) console.log(`  ✗ ${describe(i)}`);
}
if (warnings.length > 0 && !QUIET) {
  for (const w of warnings) console.log(`  ⚠ ${w}`);
}
if (synced) {
  if (!QUIET) console.log(`[check-sync] ✅ node_modules 与 package-lock.json / 源树一致（印记 ${stamp.hash.slice(0, 8)}）`);
} else {
  console.log(`[check-sync] 处置：./sha.sh sync（根与包级的 build/check/test 入口会自动跑，DIY_AUTO_SYNC=0 关）`);
}
process.exit(synced ? 0 : 1);
