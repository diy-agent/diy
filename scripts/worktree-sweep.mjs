#!/usr/bin/env node
// scripts/worktree-sweep.mjs — 存量 worktree 的「能不能删」判定（##u9）。
//
// 为什么需要：`diy.worktrees/` 下攒了一堆已完成任务的分支（2026-12-13 实测 37 个）。
// 删错一个的代价是别人的活跟着没了（而且 git 分不清「谁是谁的」——2026-11-21 真删过一个还在改的），
// 所以这支脚本**只判不删**：给一张可删清单 + 每条的依据，删由人点头。
//
// 判据（三条都要满足才算「可删」）：
//   ① 分支已并入基线（`merge-base --is-ancestor <branch> <base>`）
//   ② 没有未提交 / 未跟踪改动（`git -C <path> status --porcelain` 为空）
//   ③ 不是 detached、不是主工作树、不是**当前所在**的那份
// 一条不满足 → 「留着」+ 说清是哪一条不满足（人一眼能判断要不要先收尾）。
//
// 用法：
//   node scripts/worktree-sweep.mjs                 # 人读清单
//   node scripts/worktree-sweep.mjs --json          # 机器读
//   node scripts/worktree-sweep.mjs --base HEAD~3   # 换合并基线（缺省 origin/main → main）
//   node scripts/worktree-sweep.mjs -v              # 连「留着」的也逐条给依据
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(process.env.DIY_CHECK_SYNC_ROOT ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const argv = process.argv.slice(2);
const JSON_OUT = argv.includes('--json');
const VERBOSE = argv.includes('-v') || argv.includes('--verbose');
const baseArg = (() => {
    const i = argv.indexOf('--base');
    return i >= 0 ? argv[i + 1] : undefined;
})();

/** 跑一条 git，失败返回 undefined（判定要能容错：路径可能已经被人手删了） */
function git(args, cwd = ROOT) {
    try {
        return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch {
        return undefined;
    }
}

function pickBase() {
    if (baseArg !== undefined) return baseArg;
    for (const ref of ['origin/main', 'main', 'HEAD']) {
        if (git(['rev-parse', '--verify', '--quiet', ref]) !== undefined) return ref;
    }
    return undefined;
}

/**
 * 内容是否已经进了 base（**squash / cherry-pick 那种**：提交不是 base 的祖先，但补丁等价）。
 *
 * 为什么必须要这条：GitHub 上 squash 合并的 PR，分支那 1 个提交永远不是 main 的祖先 ——
 * 只认祖先会把「明明合完了」的 20 条全判成「留着」，清单就白出了（2026-12-13 实测）。
 * `git cherry <base> <branch>` 按 patch-id 比：全部 `-` = 等价补丁都在上游。
 */
function contentMerged(branch) {
    const out = git(['cherry', base, branch]);
    if (out === undefined) return false;
    const lines = out.split('\n').filter(Boolean);
    return lines.length > 0 && lines.every((l) => l.startsWith('-'));
}

/** 解析 `git worktree list --porcelain`（空行分块、`key value` 行） */
function listWorktrees() {
    const raw = git(['worktree', 'list', '--porcelain']) ?? '';
    const out = [];
    let cur;
    for (const line of raw.split('\n')) {
        if (line.startsWith('worktree ')) {
            if (cur) out.push(cur);
            cur = { path: line.slice('worktree '.length) };
        } else if (cur && line.startsWith('branch ')) {
            cur.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
        } else if (cur && line === 'detached') {
            cur.detached = true;
        } else if (cur && line === 'bare') {
            cur.bare = true;
        }
    }
    if (cur) out.push(cur);
    return out;
}

const base = pickBase();
if (base === undefined) {
    console.error('worktree-sweep：找不到合并基线（origin/main / main / HEAD 都不可用）');
    process.exit(2);
}
const baseSha = git(['rev-parse', base]);

const here = git(['rev-parse', '--show-toplevel']);
const entries = listWorktrees();
const rows = [];

for (const entry of entries) {
    if (entry.bare) continue;
    // 主工作树（`git worktree list` 的第一条）不参与：「仓本身」不是待清的候选
    if (path.resolve(entry.path) === path.resolve(entries[0].path) && entry === entries[0]) continue;

    const isHere = here !== undefined && path.resolve(entry.path) === path.resolve(here);
    // 目录已经不在、只剩 `.git/worktrees/<id>` 登记（常见成因：有人直接 `rm -rf` 而不是
    // `git worktree remove`）。这种 **`git worktree remove` 会失败**，该走 `git worktree prune`，
    // 不能混进「可删」清单里让照抄的人白跑一条。
    const gone = !existsSync(entry.path);
    const dirty = (git(['-C', entry.path, 'status', '--porcelain']) ?? '').split('\n').filter(Boolean).length;
    const branch = entry.branch;
    const isAncestor =
        branch === undefined ? undefined : git(['merge-base', '--is-ancestor', `${branch}^{commit}`, `${base}^{commit}`]) !== undefined;
    const squashed = isAncestor === false && branch !== undefined ? contentMerged(branch) : false;
    const merged = isAncestor === true || squashed;
    const ahead = branch === undefined ? undefined : Number(git(['rev-list', '--count', `${base}..${branch}`]) ?? '0');
    const missing = branch !== undefined && merged !== true && git(['rev-parse', '--verify', '--quiet', branch]) === undefined;

    const reasons = [];
    if (gone) reasons.push('目录已不存在（登记残留，用 `git worktree prune --expire now` 收）');
    else if (isHere) reasons.push('当前所在的这份');
    if (branch === undefined) reasons.push('detached HEAD（没有分支可对照）');
    else if (isAncestor === undefined) reasons.push('分支引用查不到（可能已被删）');
    else if (merged !== true) reasons.push(`有 ${String(ahead ?? '?')} 个提交没并入 ${base}`);
    if (dirty > 0) reasons.push(`${String(dirty)} 个未提交 / 未跟踪改动`);
    if (missing) reasons.push('分支名存在但 ref 不在（悬空）');

    rows.push({
        path: entry.path,
        branch: branch ?? '(detached)',
        mergedByBase: merged === true,
        squashed,
        ahead: ahead ?? 0,
        dirty,
        prunable: gone,
        deletable: reasons.length === 0,
        reasons,
    });
}

const deletable = rows.filter((r) => r.deletable);
const prunable = rows.filter((r) => r.prunable);

if (JSON_OUT) {
    console.log(JSON.stringify({ base, baseSha, total: rows.length, deletable: deletable.length, entries: rows }, null, 2));
    process.exit(0);
}

const widthPath = Math.min(60, Math.max(...rows.map((r) => r.path.replace(`${ROOT}/`, '').length), 10));
const line = (r) => {
    const rel = r.path.replace(`${ROOT}/`, '');
    return `${r.deletable ? '✓' : '·'} ${rel.padEnd(widthPath)}  ${r.branch.padEnd(34)}  ${r.deletable ? '可删' : `留着：${r.reasons.join('；')}`}`;
};

console.log(`合并基线：${base}（${String(baseSha).slice(0, 7)}）`);
const prunableNote = prunable.length === 0 ? '' : ` · 登记残留 ${String(prunable.length)} 条（目录已不在）`;
console.log(`存量 worktree：${String(rows.length)} 条 · 可删 ${String(deletable.length)} 条${prunableNote}\n`);
for (const r of rows) {
    if (!r.deletable && !VERBOSE) continue;
    console.log(line(r));
}
if (!VERBOSE && deletable.length !== rows.length) console.log(`（另有 ${String(rows.length - deletable.length)} 条「留着」，加 -v 看依据）`);
if (prunable.length > 0) console.log('\n目录已不在的（收登记，不碰任何文件）：\n  git worktree prune --expire now');
console.log('\n删除由人点头后执行（脚本只判不删）：');
for (const r of deletable) console.log(`  git worktree remove ${r.path}`);
