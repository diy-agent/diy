#!/usr/bin/env node
// scripts/release.mjs — 发版工具：bump 版本 + 同步仓内引用 + 看谁还没发（##522）
//
// 为什么需要（用户 2026-11-10：「能否有个发布流程的工具，现在要手工改 version」）：
// npm 不允许重发同版本 ⇒ 每次发布前必须先改 version。而 version 不在一处：
//   ① 包自己的 package.json；
//   ② 指向它的**内部依赖范围**（`^x.y.z` / `x.y.z`）—— npm-publish-common 的
//      resolveInternalDeps 会在发布时按仓内版本改写，但仓内写着旧范围会让「读代码的人以为
//      装的就是那个版本」，且范围的校验/告警本身也是噪音；
//   ③ package-lock.json 里该 workspace 目录的 `version`（不改则 `npm ci` 与 package.json 失配）。
// 手工改三处，漏一处就在 publish / npm ci 上炸；本脚本把「一处决定、三处同步」固化下来。
//
// 用法（仓根跑；`./sha.sh release ...` 是同一件事的入口）：
//   node scripts/release.mjs status                      本地版本 vs registry（谁还没发）
//   node scripts/release.mjs bump patch|minor|major      全量 bump（缺省）
//       [--only a,b]       只 bump 这几个（仓相对目录或包名）
//       [--set 包=版本]    指定成品版本（不跑 bump 算法），可与 --only 混用
//       [--dry-run]        只打印将改什么，不落盘
//   node scripts/release.mjs dev [--only a,b] [--all] [--stamp <UTC YYYYMMDDHHmm>] [--dry-run] [--skip-build]
//       手动发 dev 测试包（给其他机器测，不随 merge main 自动发）：
//       版本 = dev 构建身份 `<base 核心三段>-dev.<UTC stamp>.<git 短 sha>`（只改发行物，不动仓内 package.json；
//       与 version.ts 的构建身份同一串，build 时用同一个 stamp 注入 → npm 版本 == 运行时 app_version），
//       npm dist-tag = `dev`（不占 latest）；缺省 = 两个 app + 本次改动的库包（相对 main）；工作区脏时拒发。
//   node scripts/release.mjs self-test                   纯逻辑自检
//
// 边界：**只改文件、不提交、不打 tag、不发包**。理由：版本号是人对外的承诺，交给 git
// review 一眼看得见；发布仍走 ./sha.sh publish（它自己会 build + 比对 registry 跳过同版本）。
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { REGISTRY } from './npm-publish-common.mjs';
import { PUBLISH_APPS, PUBLISH_TARGETS } from './publish-targets.mjs';
import { REPO_ROOT, workspaceDirs } from './workspace-dirs.mjs';

const execFileP = promisify(execFile);

// ── 纯逻辑（self-test 覆盖；改这里请同步加用例） ──────────────────────────────

/** `0.1.0` + patch → `0.1.1`；预发布后缀（`0.1.0-beta.1`）按「只动核心三段」处理 */
export function bumpVersion(version, kind) {
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
    if (!m) throw new Error(`版本号解析不了：${version}`);
    let [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (kind === 'major') [major, minor, patch] = [major + 1, 0, 0];
    else if (kind === 'minor') [minor, patch] = [minor + 1, 0];
    else if (kind === 'patch') patch += 1;
    else throw new Error(`bump 只认 patch / minor / major，收到：${kind}`);
    return `${major}.${minor}.${patch}`;
}

/**
 * 依赖范围跟着仓内版本走。
 * @returns 新范围；不是「指这个精确版本」的写法（`*` / `workspace:*` / `file:` / 自己写的区间）→ null（不动）
 */
export function followRange(range, oldVersion, newVersion) {
    const prefix = range.startsWith('^') ? '^' : range.startsWith('~') ? '~' : '';
    const bare = prefix ? range.slice(1) : range;
    if (bare !== oldVersion) return null; // `*` / `file:…` / 区间（`>=1 <2`）都不归 bump 管
    return `${prefix}${newVersion}`;
}

/**
 * dev 构建身份版本串：`0.0.4` + `202612250900` + `7fde98b70` → `0.0.4-dev.202612250900.7fde98b70`。
 * 与 `pkgs.ts/app/diy-runtime/src/version.ts` 的 `formatDevVersion` 同一格式（semver 预发布语法）：
 *   · base 取**核心三段** `X.Y.Z`（仓内版本带 `-next.N` 时先剥掉预发布后缀，与 version.ts 同规则）
 *   · stamp = UTC `YYYYMMDDHHmm`（12 位数字，可预发布号排序）；commit = 7~40 位小写 hex
 * 同一 commit 重发 → stamp 不同就是新版本号（npm 不许重发同版本）。
 */
export function devBuildVersion(base, stamp, commit) {
    const core = /^(\d+\.\d+\.\d+)/.exec(base)?.[1];
    if (!core) throw new Error(`dev 版本串的 base 不是合法 semver：${JSON.stringify(base)}`);
    if (typeof stamp !== 'string' || !/^\d{12}$/.test(stamp)) {
        throw new Error(`dev 版本串的 stamp 非法（要 UTC YYYYMMDDHHmm 12 位数字）：${JSON.stringify(stamp)}`);
    }
    if (typeof commit !== 'string' || !/^[0-9a-f]{7,40}$/.test(commit)) {
        throw new Error(`dev 版本串的 commit 非法（要 7~40 位小写 hex）：${JSON.stringify(commit)}`);
    }
    return `${core}-dev.${stamp}.${commit}`;
}

/** 当前时刻的 UTC stamp `YYYYMMDDHHmm`（与 version.ts 的 buildStampOf 同口径） */
export function currentUtcStamp(date = new Date()) {
    const iso = date.toISOString();
    return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}`;
}

/** 文件路径 → 所属包目录（最长前缀匹配；不属于任何包目录的文件忽略，返回排序后的目录列表） */
export function matchPackageDirs(files, dirs) {
    const out = new Set();
    for (const file of files) {
        const norm = file.replace(/^\.\//, '');
        let best = null;
        for (const dir of dirs) {
            if ((norm === dir || norm.startsWith(`${dir}/`)) && (!best || dir.length > best.length)) best = dir;
        }
        if (best) out.add(best);
    }
    return [...out].sort();
}

// ── 自动 changeset（按 git 提交算「哪些包改了、该升哪一级」）──────────────────────

/** bump 级别排序（合并多条提交时取最高） */
const BUMP_RANK = { patch: 1, minor: 2, major: 3 };

/**
 * conventional commit 标题（+ body）→ bump 级别；返回 null = 这条提交不触发发版。
 *   `feat` → minor；`fix` / `refactor` / `perf` / `style` / `revert` → patch；
 *   `!`（`feat!: …`）或 body 里 `BREAKING CHANGE:` → major；
 *   `docs` / `chore` / `test` / `ci` / `build` → null；
 *   非 conventional 标题（没冒号前缀）→ patch（宁可多升不漏升）。
 */
export function commitBumpLevel(subject, body = '') {
    if (/^[a-zA-Z]+(\([^)]*\))?!:/.test(subject) || /(^|\n)BREAKING[ -]CHANGE:/.test(body)) return 'major';
    const type = /^([a-zA-Z]+)(?:\([^)]*\))?:/.exec(subject)?.[1]?.toLowerCase();
    if (type === 'feat') return 'minor';
    if (['fix', 'refactor', 'perf', 'style', 'revert'].includes(type)) return 'patch';
    if (['docs', 'chore', 'test', 'ci', 'build'].includes(type)) return null;
    return 'patch';
}

/**
 * 提交集合 → 每个发布包的最高 bump 级别。
 * commits: [{ sha, subject, body, files: string[] }]；packages: [{ dir, name }]
 * 口径：改动文件先滤掉文档（*.md）与测试（tests/），再按「最长前缀」归到包目录（matchPackageDirs）；
 * 同一包被多条提交改到 → 取最高级别（patch < minor < major），并收集相关提交短 sha。
 * @returns Map<name, { dir, level, commits: string[] }>
 */
export function aggregateChangesets(commits, packages) {
    const byDir = new Map(packages.map((p) => [p.dir, p]));
    const dirs = packages.map((p) => p.dir);
    const lists = new Map(); // name → { dir, commits: [{sha, level}] }
    for (const c of commits) {
        const level = commitBumpLevel(c.subject, c.body);
        if (!level) continue;
        const relevant = c.files.filter((f) => !/\.md$/i.test(f) && !/(^|\/)tests?\//.test(f));
        for (const dir of matchPackageDirs(relevant, dirs)) {
            const pkg = byDir.get(dir);
            if (!lists.has(pkg.name)) lists.set(pkg.name, { dir, commits: [] });
            lists.get(pkg.name).commits.push({ sha: c.sha, level });
        }
    }
    const out = new Map();
    for (const [name, v] of lists) {
        let level = 'patch';
        for (const it of v.commits) if (BUMP_RANK[it.level] > BUMP_RANK[level]) level = it.level;
        out.set(name, { dir: v.dir, level, commits: v.commits.map((it) => it.sha) });
    }
    return out;
}

/** changeset md 文本（frontmatter 包名按字典序；正文列参与推导的提交） */
export function renderChangeset(bumps, commitLines) {
    const keys = [...bumps.keys()].sort();
    const fm = keys.map((name) => `'${name}': ${bumps.get(name).level}`).join('\n');
    const body = commitLines.length
        ? commitLines.map((l) => `- \`${l.sha}\` ${l.subject}`).join('\n')
        : '（无提交明细）';
    return `---\n${fm}\n---\n\n自动生成（\`./sha.sh release changeset\`，按 git 提交推导：feat→minor · fix/refactor/perf→patch · \`!\`/BREAKING CHANGE→major）：\n\n${body}\n`;
}

/** 在 lock 文本里把某 workspace 目录条目的 version 改掉（该锁文件是按 2 空格序列化的，可解析后写回） */
export function bumpLock(lock, dirs, bumps) {
    for (const dir of dirs) {
        const entry = lock.packages?.[dir];
        if (!entry) continue; // 该目录不在 lock 里（新包还没 install 过）：留给 npm 自己补
        const next = bumps.get(dir);
        if (next) entry.version = next;
    }
    return lock;
}

/**
 * bun.lock（JSONC 风格：带尾逗号，不能 JSON.parse）里把各 workspace 目录的 version 改掉（文本级）。
 * 见 `changeset version` 后 lock 会与 package.json 失配：它只改 package.json + CHANGELOG。
 */
export function syncBunLock(text, versions) {
    let out = text;
    for (const [dir, version] of versions) {
        const keyIdx = out.indexOf(`"${dir}": {`);
        if (keyIdx < 0) continue;
        const seg = out.slice(keyIdx, keyIdx + 500);
        const m = /"version": "[^"]*"/.exec(seg);
        if (!m) continue;
        out = out.slice(0, keyIdx) + seg.replace(m[0], `"version": "${version}"`) + out.slice(keyIdx + seg.length);
    }
    return out;
}

/**
 * 把各 workspace 的 package.json 版本号对齐进 lock 文件（package-lock.json + bun.lock）并重写 sync 印记。
 *
 * 为什么需要：`changeset version`（changesets）只改 `package.json` + `CHANGELOG.md`，**不动 lock** ——
 * 而两个 lock 都记了 workspace 的 version；不对齐的话 `npm ci` 会报失配、`check-sync` 会把同步印记判落后
 * （下一次 `./sha.sh check` 触发全量 sync）。
 */
function syncLockVersions({ dryRun }) {
    const versions = new Map(); // dir → version
    for (const { dir, file } of workspaceManifests()) {
        const pkg = readJson(file);
        if (pkg.version) versions.set(dir, pkg.version);
    }
    let npmChanged = 0;
    const lockPath = path.join(REPO_ROOT, 'package-lock.json');
    if (existsSync(lockPath)) {
        const lock = readJson(lockPath);
        const before = JSON.stringify(lock);
        bumpLock(lock, [...versions.keys()], versions);
        if (JSON.stringify(lock) !== before) {
            npmChanged = 1;
            if (!dryRun) writeJson(lockPath, lock);
        }
    }
    let bunChanged = 0;
    const bunPath = path.join(REPO_ROOT, 'bun.lock');
    if (existsSync(bunPath)) {
        const before = readFileSync(bunPath, 'utf8');
        const after = syncBunLock(before, versions);
        if (after !== before) {
            bunChanged = 1;
            if (!dryRun) writeFileSync(bunPath, after);
        }
    }
    console.log(
        `lock 同步：package-lock.json ${npmChanged ? (dryRun ? '会改' : '已改') : '无需改'}、bun.lock ${
            bunChanged ? (dryRun ? '会改' : '已改') : '无需改'
        }`,
    );
    if (dryRun) return;
    try {
        execFileSync('node', [path.join(REPO_ROOT, 'scripts/check-sync.mjs'), '--write-stamp'], {
            cwd: REPO_ROOT,
            stdio: 'inherit',
        });
    } catch {
        console.log('（跳过 sync 印记重写：本 worktree 还没有 node_modules，跑过 ./sha.sh sync 后再来）');
    }
}

/**
 * `./sha.sh release version`：本地手跑 `changeset version`（消费 `.changeset/*.md` → 改 package.json 版本号 +
 * 写 CHANGELOG.md），随后把 lock 里的 workspace 版本号对齐（changesets 不碰 lock）。
 * “Version Packages PR”就是这个命令的输出提交成一个 PR（本地手跑，不接 GitHub Actions）。
 */
function versionCmd({ dryRun }) {
    const bin = path.join(REPO_ROOT, 'node_modules', '@changesets', 'cli', 'bin.js');
    if (!existsSync(bin)) {
        throw new Error('找不到 @changesets/cli（node_modules/@changesets/cli/bin.js）—— 先跑 ./sha.sh sync');
    }
    if (dryRun) {
        // changesets v3 的 `version` 没有 --dry-run：只打印 lock 同步计划，不动文件
        console.log('（changeset version 没有 --dry-run：只列 lock 同步计划）');
        syncLockVersions({ dryRun: true });
        return;
    }
    execFileSync('node', [bin, 'version'], { cwd: REPO_ROOT, stdio: 'inherit' });
    syncLockVersions({ dryRun: false });
}

// ── 读写 ─────────────────────────────────────────────────────────────────────

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

/**
 * 写回时**保留原文件的缩进与行尾**：仓里 package.json 有 2 空格也有 4 空格的，
 * 统一成 2 空格会把整个文件重排（bump 一个版本号产生几百行 diff，review 就废了）。
 */
const writeJson = (p, o) => {
    const text = readFileSync(p, 'utf8');
    const indent = /\n([ \t]+)"/.exec(text)?.[1] ?? '  ';
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    let out = JSON.stringify(o, null, indent);
    if (eol !== '\n') out = out.replace(/\n/g, eol);
    writeFileSync(p, text.endsWith('\n') ? `${out}${eol}` : out);
};
const rel = (p) => path.relative(REPO_ROOT, p);

/** 仓内所有 workspace 包（含 apps/*）：dir → package.json 路径 */
function workspaceManifests() {
    return workspaceDirs(REPO_ROOT).map((dir) => ({ dir, file: path.join(REPO_ROOT, dir, 'package.json') }));
}

// ── status ──────────────────────────────────────────────────────────────────

async function latestPublished(name) {
    try {
        const { stdout } = await execFileP('npm', ['view', name, 'version', '--registry', REGISTRY], {
            encoding: 'utf8',
        });
        return stdout.trim() || null;
    } catch {
        return null; // 没发过 / 网络不通 —— 两者都记「-」
    }
}

async function status() {
    const rows = await Promise.all(
        PUBLISH_TARGETS.map(async (dir) => {
            const pkg = readJson(path.join(REPO_ROOT, dir, 'package.json'));
            return { dir, name: pkg.name, local: pkg.version, remote: await latestPublished(pkg.name) };
        }),
    );
    const w = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n));
    console.log(`${w('目录', 30)} ${w('包名', 30)} ${w('本地', 10)} ${w('registry', 10)} 状态`);
    let pending = 0;
    for (const r of rows) {
        const state = r.remote === null ? '未发布' : r.remote === r.local ? '已发' : `待发（registry=${r.remote}）`;
        if (r.remote !== r.local) pending += 1;
        console.log(`${w(r.dir, 30)} ${w(r.name, 30)} ${w(r.local, 10)} ${w(r.remote ?? '-', 10)} ${state}`);
    }
    console.log(`\n${rows.length} 个可发布目标，其中 ${pending} 个本地版本与 registry 不同（= 该发或该 bump）`);
}

// ── bump ────────────────────────────────────────────────────────────────────

function bump(kind, { only, sets, dryRun }) {
    const manifests = workspaceManifests();
    const targets = new Map(); // dir → pkg
    for (const dir of PUBLISH_TARGETS) {
        const file = path.join(REPO_ROOT, dir, 'package.json');
        targets.set(dir, { dir, file, pkg: readJson(file) });
    }
    const byName = new Map([...targets.values()].map((t) => [t.pkg.name, t]));
    const dirToTarget = new Map([...targets.values()].map((t) => [t.dir, t]));

    // 选哪些：--only 给了就只动它们；--set 里点名的也算
    const picked = new Set();
    for (const raw of only) {
        const t = dirToTarget.get(raw) ?? byName.get(raw);
        if (!t) throw new Error(`--only 里找不到：${raw}（写仓相对目录或包名）`);
        picked.add(t);
    }
    for (const [key] of sets) {
        const t = dirToTarget.get(key) ?? byName.get(key);
        if (!t) throw new Error(`--set 里找不到：${key}`);
        picked.add(t);
    }
    const chosen = picked.size > 0 ? [...picked] : [...targets.values()];

    const bumps = new Map(); // dir → { name, from, to }
    for (const t of chosen) {
        const from = t.pkg.version;
        const explicit = sets.get(t.dir) ?? sets.get(t.pkg.name);
        const to = explicit ?? bumpVersion(from, kind);
        if (to === from) throw new Error(`${t.pkg.name} 的新版本与旧版本相同（${from}）`);
        bumps.set(t.dir, { name: t.pkg.name, from, to });
    }
    // 新版本 → 旧版本（改引用时按旧值匹配，避免误伤写死成别的版本的少数依赖）
    const byPackage = new Map([...bumps.values()].map((b) => [b.name, b]));

    console.log(`bump（${kind}）${bumps.size} 个目标${dryRun ? '（dry-run，不落盘）' : ''}：`);
    for (const b of bumps.values()) console.log(`  ${b.name}  ${b.from} → ${b.to}`);

    // ① 包自身的 package.json
    for (const [dir, b] of bumps) {
        const t = targets.get(dir);
        t.pkg.version = b.to;
        if (!dryRun) writeJson(t.file, t.pkg);
    }

    // ② 仓内引用它的依赖范围（含 devDependencies 等；范围写法见 followRange）
    let rangeEdits = 0;
    for (const { dir, file } of manifests) {
        const pkg = readJson(file);
        let touched = false;
        for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
            const deps = pkg[field];
            if (!deps) continue;
            for (const [name, range] of Object.entries(deps)) {
                const b = byPackage.get(name);
                if (!b) continue;
                const next = followRange(range, b.from, b.to);
                if (!next) continue;
                if (!dryRun) deps[name] = next;
                touched = true;
                rangeEdits += 1;
                console.log(`  · ${dir}: ${name} ${range} → ${next}`);
            }
        }
        if (touched && !dryRun) writeJson(file, pkg);
    }

    // ③ package-lock.json 的 workspace 条目（npm ci 按它对版本）
    const lockPath = path.join(REPO_ROOT, 'package-lock.json');
    const lock = readJson(lockPath);
    const before = JSON.stringify(lock);
    bumpLock(
        lock,
        [...bumps.keys()],
        new Map([...bumps].map(([dir, b]) => [dir, b.to])),
    );
    const lockChanged = JSON.stringify(lock) !== before;
    if (lockChanged && !dryRun) writeJson(lockPath, lock);

    console.log(
        `\n合计：${bumps.size} 个版本、${rangeEdits} 处依赖范围${
            lockChanged ? (dryRun ? '、package-lock.json 会同步' : '、package-lock.json 已同步') : ''
        }`,
    );
    if (dryRun) return;
    // ④ 重写 sync 印记：它的 hash 覆盖 package-lock.json + 各包 package.json 全文，
    //    只改版本号时 node_modules 的**链接关系**并没有变，重写才算诚实 —— 否则下一次
    //    ./sha.sh check 会判「node_modules 落后」并触发一次全量 npm i（几分钟）。
    try {
        execFileSync('node', [path.join(REPO_ROOT, 'scripts/check-sync.mjs'), '--write-stamp'], {
            cwd: REPO_ROOT,
            stdio: 'inherit',
        });
    } catch {
        console.log('（跳过 sync 印记重写：本 worktree 还没有 node_modules，跑过 ./sha.sh sync 后再来）');
    }
    console.log('下一步：./sha.sh build && ./sha.sh publish --dry-run（先演练一遍）→ ./sha.sh publish → git commit');
}

// ── dev 测试包发布（给其他机器测试用；手动按需触发，不随 merge main 自动发）───────────

const gitOut = (args) => {
    try {
        return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    } catch {
        return '';
    }
};

function readTarget(dir, kind) {
    const pkg = readJson(path.join(REPO_ROOT, dir, 'package.json'));
    return { dir, kind, name: pkg.name, version: pkg.version };
}

function allPublishTargets() {
    return [
        ...PUBLISH_TARGETS.filter((dir) => existsSync(path.join(REPO_ROOT, dir, 'package.json'))).map((d) =>
            readTarget(d, 'lib'),
        ),
        ...PUBLISH_APPS.filter((dir) => existsSync(path.join(REPO_ROOT, dir, 'package.json'))).map((d) =>
            readTarget(d, 'app'),
        ),
    ];
}

/** 相对 main（merge-base）的变化文件 + 未跟踪文件（工作区/分叉上的改动都算） */
function changedFilesSinceMain() {
    const files = new Set();
    const main = gitOut(['rev-parse', '--verify', '--quiet', 'main']);
    const base = main ? gitOut(['merge-base', 'HEAD', 'main']) || main : 'HEAD';
    for (const line of gitOut(['diff', '--name-only', base]).split('\n')) {
        if (line.trim()) files.add(line.trim());
    }
    for (const line of gitOut(['ls-files', '--others', '--exclude-standard']).split('\n')) {
        if (line.trim()) files.add(line.trim());
    }
    return [...files];
}

/** 选 dev 测试包目标：--only 指定；--all 全量；缺省 = 两个 app + 相对 main 改过的库包 */
function selectCanaryTargets({ only, all }) {
    const targets = allPublishTargets();
    const byDir = new Map(targets.map((t) => [t.dir, t]));
    const byName = new Map(targets.map((t) => [t.name, t]));
    if (only.length) {
        return only.map((raw) => {
            const t = byDir.get(raw) ?? byName.get(raw);
            if (!t) throw new Error(`--only 里找不到可发布目标：${raw}（写仓相对目录或包名）`);
            return t;
        });
    }
    if (all) return targets;
    const libs = targets.filter((t) => t.kind === 'lib');
    const apps = targets.filter((t) => t.kind === 'app');
    // 只算会影响发布物的改动：文档（*.md）与测试（tests/ 或 test/）不算
    const relevant = changedFilesSinceMain().filter((f) => !/\.md$/.test(f) && !/(^|\/)tests?\//.test(f));
    const changed = new Set(matchPackageDirs(relevant, libs.map((t) => t.dir)));
    return [...libs.filter((t) => changed.has(t.dir)), ...apps];
}

/** 各 app 的「出构建产物」子命令（缺省 sha.sh build） */
const APP_BUILD_CMD = { 'pkgs.ts/app/diy': 'bundle' };

function runCmd(cmd, args, env) {
    console.log(`\n▶ ${cmd} ${args.join(' ')}`);
    execFileSync(cmd, args, { cwd: REPO_ROOT, stdio: 'inherit', env });
}

function dev({ only, all, dryRun, skipBuild, stamp }) {
    const targets = selectCanaryTargets({ only, all });
    if (!targets.length) {
        console.log('没有要发的目标（可用 --only / --all 指定）');
        return;
    }
    // 发布进 npm 的版本 = dev 构建身份：必须是干净工作区的 HEAD，`.dirty` 不许上 npm
    const dirty = gitOut(['status', '--porcelain']);
    if (dirty && !dryRun) {
        throw new Error(
            `工作区有未提交改动，拒绝发 dev 构建身份（.dirty 不能上 npm；先 commit / stash）：\n${dirty.split('\n').slice(0, 10).join('\n')}`,
        );
    }
    const commit = gitOut(['rev-parse', '--short=7', 'HEAD']);
    if (!/^[0-9a-f]{7,40}$/.test(commit)) throw new Error(`取不到 git commit（git rev-parse --short=7 HEAD 输出：${JSON.stringify(commit)}）`);
    const tagStamp = stamp ?? currentUtcStamp();
    const versions = new Map(targets.map((t) => [t.name, devBuildVersion(t.version, tagStamp, commit)]));
    console.log(`dev 测试包发布（stamp=${tagStamp}，commit=${commit}，dist-tag=dev${dryRun ? '，dry-run' : ''}）：`);
    for (const t of targets) console.log(`  ${t.name}  ${t.version} → ${versions.get(t.name)}  (${t.dir})`);

    // 版本覆盖走环境变量：只影响发行物与内部依赖范围，不动仓内 package.json。
    // 同一个 stamp / commit 传给 build → bundle 里注入的 __DIY_APP_VERSION__ == 发行版本号
    // （否则 build 现算的 stamp 可能跨一分钟，npm 版本与运行时 app_version 又对不上）。
    const env = {
        ...process.env,
        DIY_BUILD_STAMP: tagStamp,
        DIY_BUILD_COMMIT: commit,
        DIY_BUILD_DIRTY: 'false',
        DIY_PUBLISH_VERSION_OVERRIDES: JSON.stringify(Object.fromEntries(versions)),
    };
    if (!skipBuild) {
        if (targets.some((t) => t.kind === 'lib')) {
            runCmd('node', ['scripts/gen-tsconfig-build-all.mjs'], env);
            runCmd('npx', ['tsc', '-b', 'build/tsconfig.build-all.json'], env);
        }
        for (const t of targets.filter((x) => x.kind === 'app')) {
            runCmd('bash', [path.join(t.dir, 'sha.sh'), APP_BUILD_CMD[t.dir] ?? 'build'], env);
        }
    }
    for (const t of targets) {
        const args =
            t.kind === 'app'
                ? ['scripts/npm-publish-app.mjs', t.dir, '--tag', 'dev', '--version', versions.get(t.name)]
                : ['scripts/npm-publish.mjs', t.dir, '--tag', 'dev', '--version', versions.get(t.name)];
        if (dryRun) args.push('--dry-run');
        runCmd('node', args, env);
    }
    const appNames = targets.filter((t) => t.kind === 'app').map((t) => t.name);
    console.log(`\n✓ dev 测试包完成：${targets.length} 个包 → dist-tag dev`);
    for (const name of appNames) console.log(`  其他机器测试：npm i -g ${name}@dev`);
}

// ── 自动 changeset（release changeset）────────────────────────────────────────

/**
 * `./sha.sh release changeset [--base <ref>] [--dry-run]`
 * 从「上一次 version 提交（chore: version packages）」到 HEAD 的提交，自动推算各发布包该升哪一级，
 * 写成 `.changeset/auto-generated.md`（固定文件名，重跑覆盖）。
 * 之后照常 `./sha.sh release version` 消费它（changesets 算版本号 + CHANGELOG + 删 changeset 文件）。
 */
function changesetCmd({ baseArg, dryRun }) {
    const cfg = readJson(path.join(REPO_ROOT, '.changeset/config.json'));
    const ignored = new Set(cfg.ignore ?? []);
    const packages = allPublishTargets()
        .filter((t) => !ignored.has(t.name))
        .filter((t) => existsSync(path.join(REPO_ROOT, t.dir, 'package.json')))
        .map((t) => ({ dir: t.dir, name: t.name }));

    const base =
        baseArg ||
        gitOut(['log', '--format=%H', '--fixed-strings', '--grep', 'chore: version packages', '-1']);
    if (!base) throw new Error('找不到上一次 version 提交（chore: version packages）—— 用 --base <ref> 指定基准');
    const baseSha = gitOut(['rev-parse', '--verify', `${base}^{commit}`]);
    if (!baseSha) throw new Error(`--base 解析不到 commit：${base}`);

    const shas = gitOut(['rev-list', '--reverse', `${baseSha}..HEAD`]).split('\n').filter(Boolean);
    const commits = shas.map((sha) => {
        const raw = gitOut(['show', '-s', '--format=%s%n%b', sha]);
        const [subject = '', ...rest] = raw.split('\n');
        const files = gitOut(['diff-tree', '--no-commit-id', '--name-only', '-r', sha]).split('\n').filter(Boolean);
        return { sha: sha.slice(0, 9), subject, body: rest.join('\n'), files };
    });
    console.log(`基准 ${baseSha.slice(0, 9)}（上一次 version 提交）→ HEAD，共 ${commits.length} 条提交`);

    const bumps = aggregateChangesets(commits, packages);
    if (!bumps.size) {
        console.log('没有需要发版的包改动（文档/测试/工作流等不算）—— 不写 changeset');
        return;
    }
    const commitLines = commits
        .filter((c) => commitBumpLevel(c.subject, c.body))
        .map((c) => ({ sha: c.sha, subject: c.subject }));
    console.log(`将写 .changeset/auto-generated.md（${bumps.size} 个包）：`);
    for (const [name, b] of [...bumps].sort(([a], [b2]) => a.localeCompare(b2))) {
        console.log(`  ${name}  ${b.level}  (${b.dir})`);
    }
    const text = renderChangeset(bumps, commitLines);
    const outPath = path.join(REPO_ROOT, '.changeset/auto-generated.md');
    if (dryRun) {
        console.log('\n--dry-run（不落盘）：\n');
        console.log(text);
        return;
    }
    writeFileSync(outPath, text);
    console.log(`\n✓ 已写 ${rel(outPath)} —— 下一步：./sha.sh release version（消费 changeset → 版本号 + CHANGELOG）`);
}

// ── 自检 ────────────────────────────────────────────────────────────────────

function selfTest() {
    const eq = (a, b, msg) => {
        const [x, y] = [JSON.stringify(a), JSON.stringify(b)];
        if (x !== y) throw new Error(`${msg}：期望 ${y}，实际 ${x}`);
    };
    eq(bumpVersion('0.1.0', 'patch'), '0.1.1', 'patch');
    eq(bumpVersion('0.1.9', 'minor'), '0.2.0', 'minor 进位');
    eq(bumpVersion('0.9.9', 'major'), '1.0.0', 'major 进位');
    eq(bumpVersion('0.1.0-beta.2', 'patch'), '0.1.1', '预发布后缀只动核心三段');
    eq(followRange('^0.1.0', '0.1.0', '0.1.1'), '^0.1.1', '插入符跟随');
    eq(followRange('0.1.0', '0.1.0', '0.1.1'), '0.1.1', '精确版本跟随');
    eq(followRange('~0.1.0', '0.1.0', '0.1.1'), '~0.1.1', '波浪号跟随');
    eq(followRange('*', '0.1.0', '0.1.1'), null, '通配不动');
    eq(followRange('file:../../x', '0.1.0', '0.1.1'), null, 'file: 不动');
    eq(followRange('>=0.1.0 <0.2.0', '0.1.0', '0.1.1'), null, '区间不动');
    eq(followRange('^0.2.0', '0.1.0', '0.1.1'), null, '写死别的版本的引用不动');
    const lock = { packages: { 'pkgs.ts/a': { version: '0.1.0' }, 'x/y': { version: '1.0.0' } } };
    bumpLock(lock, ['pkgs.ts/a', 'nope/z'], new Map([['pkgs.ts/a', '0.1.1'], ['nope/z', '9.9.9']]));
    eq(lock.packages['pkgs.ts/a'].version, '0.1.1', 'lock 条目跟随');
    eq(lock.packages['nope/z'], undefined, 'lock 里没有的目录不凭空造');
    eq(devBuildVersion('0.0.4', '202612250900', '7fde98b70'), '0.0.4-dev.202612250900.7fde98b70', 'dev 构建身份版本串');
    eq(devBuildVersion('0.0.5-next.0', '202612250900', 'abc1234'), '0.0.5-dev.202612250900.abc1234', 'base 带预发布后缀取核心三段');
    eq(currentUtcStamp(new Date('2026-12-25T09:00:30Z')), '202612250900', 'UTC stamp 格式');
    let threw = false;
    try {
        devBuildVersion('0.0.4', '2026-12-25', 'abc1234');
    } catch {
        threw = true;
    }
    eq(threw, true, 'stamp 非法要报错');
    threw = false;
    try {
        devBuildVersion('0.0.4', '202612250900', 'XYZ');
    } catch {
        threw = true;
    }
    eq(threw, true, 'commit 非法要报错');
    eq(
        matchPackageDirs(
            ['pkgs.ts/app/diy-runtime/src/a.ts', 'docs/x.md', 'pkgs.ts/app/diy/src/index.ts'],
            ['pkgs.ts/app/diy-runtime', 'pkgs.ts/app/diy', 'apps/diy'],
        ),
        ['pkgs.ts/app/diy', 'pkgs.ts/app/diy-runtime'],
        '文件→包目录（最长前缀）',
    );
    eq(
        syncBunLock('"workspaces": {\n  "pkgs.ts/a": {\n    "name": "@diy-agent/a",\n    "version": "0.1.0",\n  },\n}', new Map([['pkgs.ts/a', '0.1.1']])),
        '"workspaces": {\n  "pkgs.ts/a": {\n    "name": "@diy-agent/a",\n    "version": "0.1.1",\n  },\n}',
        'bun.lock 的 workspace version 跟着改',
    );
    eq(commitBumpLevel('feat(ui): 新界面'), 'minor', 'feat → minor');
    eq(commitBumpLevel('fix(startup): 修崩溃'), 'patch', 'fix → patch');
    eq(commitBumpLevel('refactor(x): 重构'), 'patch', 'refactor → patch');
    eq(commitBumpLevel('feat(api)!: 破坏性改动'), 'major', '! → major');
    eq(commitBumpLevel('fix: x', 'BREAKING CHANGE: 改了契约'), 'major', 'BREAKING CHANGE → major');
    eq(commitBumpLevel('docs(standards): 文档'), null, 'docs 不发版');
    eq(commitBumpLevel('chore: 杂活'), null, 'chore 不发版');
    eq(commitBumpLevel('test: 补测试'), null, 'test 不发版');
    eq(commitBumpLevel('随手改改'), 'patch', '非 conventional → patch');
    const pkgs = [
        { dir: 'pkgs.ts/ui/entity-chat', name: '@diy-agent/entity-chat' },
        { dir: 'pkgs.ts/ui/chat-transport-rpc', name: '@diy-agent/chat-transport-rpc' },
        { dir: 'apps/diy', name: '@diy-agent/app-diy' },
    ];
    const bumps = aggregateChangesets(
        [
            { sha: 'aaaaaaaaa', subject: 'feat(ui): 新聊天界面', body: '', files: ['pkgs.ts/ui/entity-chat/src/a.ts', 'pkgs.ts/ui/entity-chat/README.md'] },
            { sha: 'bbbbbbbbb', subject: 'fix: 修一个 bug', body: '', files: ['pkgs.ts/ui/entity-chat/src/b.ts', 'pkgs.ts/ui/entity-chat/tests/a.test.ts'] },
            { sha: 'ccccccccc', subject: 'docs: 只改文档', body: '', files: ['pkgs.ts/ui/chat-transport-rpc/README.md'] },
            { sha: 'ddddddddd', subject: 'fix(release): 工作流', body: '', files: ['.github/workflows/release.yml'] },
        ],
        pkgs,
    );
    eq(bumps.size, 1, '自动 changeset 只算改了源码的包（文档/测试/工作流不算）');
    eq(bumps.get('@diy-agent/entity-chat')?.level, 'minor', '同包多条提交取最高级别');
    eq(bumps.get('@diy-agent/entity-chat')?.commits, ['aaaaaaaaa', 'bbbbbbbbb'], '收集相关提交');
    eq(
        renderChangeset(bumps, [{ sha: 'aaaaaaaaa', subject: 'feat(ui): 新聊天界面' }]).startsWith(
            "---\n'@diy-agent/entity-chat': minor\n---\n",
        ),
        true,
        'changeset 文本 frontmatter',
    );
    console.log('✓ release.mjs 自检通过（33 例）');
}

// ── 入口 ────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const cmd = argv[0];
/** 取 `--x v` 与 `--x=v` 两种写法的值（只认一种的话，另一种会静默丢失 —— ##522 的教训） */
const valuesOf = (name) =>
    argv
        .flatMap((a, i) => (a === `--${name}` ? [argv[i + 1]] : a.startsWith(`--${name}=`) ? [a.slice(name.length + 3)] : []))
        .filter((v) => v !== undefined);
const dryRun = argv.includes('--dry-run');
const only = valuesOf('only').flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean);
const sets = new Map(
    valuesOf('set').map((kv) => {
        const [k, v] = kv.split('=');
        if (!k || !v) throw new Error(`--set 要写成 包=版本，收到：${kv}`);
        return [k, v];
    }),
);

const USAGE = `用法：./sha.sh release <子命令>
  status                                    本地版本 vs registry（谁还没发）
  version [--dry-run]                       跑 changeset version（消费 .changeset/*.md → 版本号 + CHANGELOG.md）
                                            + 把 lock 的 workspace 版本对齐；输出提成 Version Packages PR
  sync-lock [--dry-run]                     只把各包 package.json 版本号同步进 package-lock/bun.lock + sync 印记
  changeset [--base <ref>] [--dry-run]      按 git 提交自动生成 .changeset/auto-generated.md
                                            （自上次 version 提交起：改了哪些包、该升 patch/minor/major）
  bump patch|minor|major [--only a,b] [--set 包=版本] [--dry-run]   手工改版本（紧急用；日常用 version）
  dev [--only a,b] [--all] [--stamp <UTC YYYYMMDDHHmm>] [--dry-run] [--skip-build]
                                            手动发 dev 测试包：版本 = dev 构建身份
                                            base 核心三段 + -dev.<stamp>.<sha> → dist-tag dev（不占 latest）
  self-test                                 纯逻辑自检`;

try {
    if (cmd === 'status') await status();
    else if (cmd === 'self-test') selfTest();
    else if (cmd === 'help' || cmd === '--help' || cmd === '-h') console.log(USAGE);
    else if (cmd === 'version') versionCmd({ dryRun });
    else if (cmd === 'changeset') changesetCmd({ baseArg: valuesOf('base')[0], dryRun });
    else if (cmd === 'sync-lock') syncLockVersions({ dryRun });
    else if (cmd === 'bump') {
        const kind = argv[1];
        if (!['patch', 'minor', 'major'].includes(kind)) throw new Error('用法：release bump patch|minor|major');
        bump(kind, { only, sets, dryRun });
    } else if (cmd === 'dev' || cmd === 'canary') {
        if (cmd === 'canary') console.warn('⚠ `release canary` 已改名 `release dev`（版本串 = dev 构建身份，dist-tag = dev）；别名为过渡保留');
        if (valuesOf('id').length) throw new Error('`--id` 已废弃：dev 版本串用 UTC stamp + HEAD 短 sha，换时刻用 `--stamp <UTC YYYYMMDDHHmm>`');
        const stamp = valuesOf('stamp')[0];
        dev({ only, all: argv.includes('--all'), dryRun, skipBuild: argv.includes('--skip-build'), stamp });
    } else {
        console.error(USAGE);
        process.exit(2);
    }
} catch (err) {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
}
