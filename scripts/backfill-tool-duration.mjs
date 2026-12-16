#!/usr/bin/env node
/*
 * 给历史里的 bash / pwsh 工具条目补 `data.durationMs` + `data.exitCode`
 *（卡片那一行「~/x: 意图 305ms」，非 0 退出再挂一个「退出 1」徽标）。
 *
 * 为什么要补：2026-12-13 起投影在 `tool.completed` 时就把耗时抠出来存成字段，但**老数据**没有；
 * 而前端没法自己 parse —— `output.preview` 到客户端之前可能已不在收尾分隔符之前了，
 * 实测一个 19 条的会话 19/19 都解析不出来。耗时只在服务端拿得到，所以一次性补进条目 JSON。
 *
 * 用法：node scripts/backfill-tool-duration.mjs <数据根或 db 路径> [...]
 *   例：node scripts/backfill-tool-duration.mjs run/diy2/lab/diy2.db ~/.diy2/diy2.db
 * 幂等：已带 durationMs 的条目跳过；只加字段，不改别的。
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

/** 绝对路径 → 数据根下的 <home>/diy2.db */
function resolveDb(arg) {
    const path = isAbsolute(arg) ? arg : resolve(process.cwd(), arg);
    if (existsSync(path) && path.endsWith('.db')) return path;
    const under = resolve(path, 'diy2.db');
    if (existsSync(under)) return under;
    throw new Error(`找不到库：${arg}`);
}

/** bash 结果头里的一行 `<key>: <n>`（头 = 文本开头到第一条 `---` 收尾） */
function numberField(text, key) {
    if (typeof text !== 'string' || !text.startsWith('---\n')) return undefined;
    const end = text.indexOf('\n---\n', 4);
    const head = end < 0 ? text.slice(0, 800) : text.slice(4, end);
    const m = new RegExp(`(?:^|\\n)${key}:\\s*(-?[0-9]+)`).exec(head);
    if (m === null) return undefined;
    const n = Number.parseInt(m[1], 10);
    return Number.isFinite(n) ? n : undefined;
}

let total = 0;
for (const arg of process.argv.slice(2)) {
    const dbPath = resolveDb(arg);
    const db = new DatabaseSync(dbPath);
    const rows = db
        .prepare(
            `select seq, item from chat_entries
             where json_extract(item, '$.type') = 'tool'
               and json_extract(item, '$.data.name') in ('bash', 'pwsh')
               and (json_extract(item, '$.data.durationMs') is null or json_extract(item, '$.data.exitCode') is null)
               and (json_extract(item, '$.data.output.preview.head') is not null
                    or json_extract(item, '$.data.result') is not null)`,
        )
        .all();
    const updateMs = db.prepare(`update chat_entries set item = json_set(item, '$.data.durationMs', ?) where seq = ?`);
    const updateExit = db.prepare(`update chat_entries set item = json_set(item, '$.data.exitCode', ?) where seq = ?`);
    let filled = 0;
    db.exec('begin');
    for (const row of rows) {
        const item = JSON.parse(row.item);
        const data = item.data ?? {};
        const text = typeof data.result === 'string' ? data.result : data.output?.preview?.head;
        const ms = numberField(text, 'duration_ms');
        const exit = numberField(text, 'exit_code');
        if (ms === undefined && exit === undefined) continue;
        if (ms !== undefined && data.durationMs === undefined) {
            const info = updateMs.run(ms, Number(row.seq));
            if (Number(info.changes) === 0) throw new Error(`没写进去：seq=${String(row.seq)}`);
        }
        if (exit !== undefined && data.exitCode === undefined) updateExit.run(exit, Number(row.seq));
        filled += 1;
    }
    db.exec('commit');
    db.close();
    console.log(`${dbPath}: 候选 ${rows.length} 条，补上 ${filled} 条`);
    total += filled;
}
console.log(`合计补上 ${total} 条`);
