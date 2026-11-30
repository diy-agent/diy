#!/usr/bin/env node
// scripts/migrate-dry-run.mjs —— 迁移演练：**拿真库（或其备份）跑一遍完整流程**。
//
// 为什么需要它（2026-11-30 用户）：「迁移实验应该直接用生产库的副本来做，才能体现问题，
// 你几条测试数据能干啥呢」。空库 + 合成夹具跑不出真库的形状 —— 真库里有「第一轮没收尾的会话」
// 这种只有真数据才有的东西，而那正是把整库迁移回滚掉的原因。
//
// 它还顺手把**备份**变成测试资产：备份批次就是「某个时点的库」，所以
//   --backup <批次目录>  = 测「从那个版本升到最新」
// 不传就是拿当前生产库的副本测「从现在升到最新」。
//
// 用法：
//   node scripts/migrate-dry-run.mjs                     # 拷生产库 → 跑真迁移 → 报四段
//   node scripts/migrate-dry-run.mjs --backup <批次目录>  # 用某个备份当起点（任意历史版本）
//   node scripts/migrate-dry-run.mjs --keep               # 保留工作区（要进去看/手工验）
//   node scripts/migrate-dry-run.mjs --db <path>          # 指定别的库文件
//
// 它跑的是**真 worker**（`apps/diy2/server/index.ts --migrate-worker`）—— 备份、迁移、校验、
// 失败回滚全部走生产同一条代码路径，不是另写一套。

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
};

const keep = flag('--keep');
const backupDir = opt('--backup');
const dbArg = opt('--db');
const defaultHome = join(homedir(), '.diy2');

let sourceDb;
let sourceSessions;
let label;
if (backupDir !== undefined) {
    const dir = resolve(backupDir);
    sourceDb = existsSync(join(dir, 'diy2.db')) ? join(dir, 'diy2.db') : undefined;
    sourceSessions = join(dir, 'sessions');
    label = `备份批次 ${basename(dir)}`;
} else {
    sourceDb = dbArg === undefined ? join(defaultHome, 'diy2.db') : resolve(dbArg);
    sourceSessions = join(dirname(sourceDb), 'sessions');
    label = `当前库 ${sourceDb}`;
}
if (sourceDb === undefined || !existsSync(sourceDb)) {
    console.error(`✗ 找不到库文件：${sourceDb ?? backupDir}`);
    process.exit(2);
}

// ── 1. 造工作区：库 + 会话；配置也带上（迁移里的外置/会话步骤会用到） ──
const work = mkdtempSync(join(tmpdir(), 'diy2-dryrun-'));
const workDb = join(work, 'diy2.db');
const copyDb = spawnSync('sqlite3', [sourceDb, `.backup '${workDb}'`], { encoding: 'utf8' });
if (copyDb.status !== 0) {
    console.error(`✗ 复制库失败：${copyDb.stderr || copyDb.error?.message}`);
    process.exit(2);
}
if (existsSync(sourceSessions)) cpSync(sourceSessions, join(work, 'sessions'), { recursive: true });
for (const name of ['model.yaml', 'providers.custom.yaml', 'personas.yaml', 'tools-surface.yaml']) {
    const from = join(dirname(sourceDb), name);
    if (existsSync(from)) cpSync(from, join(work, name));
}
if (existsSync(join(dirname(sourceDb), 'data'))) {
    cpSync(join(dirname(sourceDb), 'data'), join(work, 'data'), { recursive: true });
}

const versionOf = (file) => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        const row = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get();
        const last = db.prepare('SELECT id FROM schema_migrations ORDER BY rowid DESC LIMIT 1').get();
        return `${String(row.n)} 条（最新 ${String(last?.id ?? '—')}）`;
    } catch {
        return '无版本表';
    } finally {
        db.close();
    }
};
const sessionCount = (dir) => {
    try {
        return readdirSync(dir).filter((name) => name.endsWith('.jsonl')).length;
    } catch {
        return 0;
    }
};

console.log(`源      ${label}`);
console.log(`        版本 ${versionOf(sourceDb)} · 会话 ${String(sessionCount(sourceSessions))} 个`);
console.log(`工作区  ${work}${keep ? '（保留）' : ''}`);

// ── 2. 跑真 worker（备份 → 迁移 → 校验 → 失败回滚，全走生产同一条路径） ──
const run = spawnSync(
    process.execPath,
    [join(ROOT, 'node_modules/.bin/tsx'), join(ROOT, 'apps/diy2/server/index.ts'), '--migrate-worker', workDb],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env } },
);
const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
const events = out
    .split('\n')
    .filter((line) => line.startsWith('@@'))
    .map((line) => {
        try {
            return JSON.parse(line.slice(2));
        } catch {
            return undefined;
        }
    })
    .filter((event) => event !== undefined);

const steps = events.filter((e) => e.kind === 'step').map((e) => e.event);
const summary = events.find((e) => e.kind === 'summary');
const error = events.find((e) => e.kind === 'error');
const logs = events.filter((e) => e.kind === 'log').map((e) => e.text);

console.log(`\n── 四段结果 ──`);
const backupLog = logs.find((text) => text.includes('已备份'));
console.log(`备份    ${backupLog === undefined ? '（没有执行 / 无需迁移）' : backupLog.replace('已备份：', '')}`);
if (steps.length > 0) {
    console.log(`迁移    ${steps.map((s) => `${s.id}:${s.state}`).join(' · ')}`);
}
if (summary !== undefined) {
    console.log(`校验    ${String(summary.sessionCheck)}`);
    console.log(`        ${String(summary.offloadCheck)} · 孤儿会话 ${String(summary.orphanSessions)}`);
    console.log(`        库 ${String(Math.round(Number(summary.dbBytesBefore) / 1048576))}MB → ${String(Math.round(Number(summary.dbBytesAfter) / 1048576))}MB · 用时 ${String(summary.durationMs)}ms`);
}
const rolledBack = error !== undefined && String(out).includes('已回滚');
console.log(`结果    ${rolledBack ? '❌ 失败并已回滚' : error === undefined && run.status === 0 ? '✅ 成功' : '❌ 失败'}`);
if (error !== undefined) console.log(`        原因：${String(error.message)}`);
console.log(`        版本 → ${versionOf(workDb)}`);

if (error !== undefined) {
    const tail = out.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('@@')).slice(-6);
    if (tail.length > 0) console.log(`\n── 尾部输出 ──\n${tail.join('\n')}`);
}

if (!keep) rmSync(work, { recursive: true, force: true });
else console.log(`\n想手工验的话：${work}`);
process.exit(rolledBack || error !== undefined ? 1 : 0);
