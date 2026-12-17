// verify-migration-prod.mts —— 拿**生产库的副本**跑一遍完整迁移，回答「升级路径还走得通吗」。
//
// 为什么必须用副本：迁移是就地改结构的（重建表、改名留档、写回会话文件）。跑在真库上，
// 一旦中途炸掉就是「生产数据半迁完」。所以这个脚本只做三件事：
//   1. 把 `<源数据根>` 里的 `diy2.db` + `sessions/` 克隆到临时目录（macOS 用 APFS 克隆，
//      几乎不占空间也不花时间；别的系统退化成普通拷贝）；
//   2. 在**副本**上 `openStore()` —— 迁移、自检、文件搬家的全部逻辑都在这一句里；
//   3. 打印每一步的结果 + 迁移前后的行数对比，然后核对源库没被碰过（哈希不变）。
//
// 用法：
//   npx tsx scripts/verify-migration-prod.mts                      # 用 ~/.diy2
//   npx tsx scripts/verify-migration-prod.mts --home ~/.diy2
//   npx tsx scripts/verify-migration-prod.mts --db <path> --label 老备份
//   npx tsx scripts/verify-migration-prod.mts --keep               # 保留副本以便手查
//
// 判据（脚本末尾自己会判）：
//   · 所有迁移步骤 state 都是 done / skipped，没有 failed；
//   · 自检（verifyDatabase）没有 error；
//   · 任务表没有 project_id 为空的行、状态只有 open / closed；
//   · 源库文件的 mtime / 大小不变。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { DatabaseSync } from 'node:sqlite';

import { openStore } from '@diy-agent/entity-runtime';
import { MIGRATION_STEPS, verifyDatabase, type MigrationStepEvent } from '@diy-agent/entity-runtime';

interface Args {
    db: string;
    label: string;
    keep: boolean;
}

function parseArgs(argv: readonly string[]): Args {
    let db = join(homedir(), '.diy2', 'diy2.db');
    let label = 'prod';
    let keep = false;
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--home') db = join(String(argv[++i]), 'diy2.db');
        else if (arg === '--db') db = resolve(String(argv[++i]));
        else if (arg === '--label') label = String(argv[++i]);
        else if (arg === '--keep') keep = true;
        else if (arg === '--help' || arg === '-h') {
            console.log('用法：verify-migration-prod.mts [--home <数据根>] [--db <库路径>] [--label <名字>] [--keep]');
            process.exit(0);
        }
    }
    return { db, label, keep };
}

/** 库的指纹：判断「跑完之后源库有没有被碰过」 */
function fingerprint(file: string): string {
    const stat = statSync(file);
    const hash = createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16);
    return `${String(stat.size)}B/${hash}`;
}

/** 一张表的行数；表不存在返回 -1（迁移前后的表集合会变，这很正常） */
function rowsOf(db: DatabaseSync, table: string): number {
    try {
        return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    } catch {
        return -1;
    }
}

// 2026-12-16 表名迁移（116）之后的现役表名；老名（tasks / entity_items / …）在迁移前统计时会是 -1
const TABLES = [
    'work_projects',
    'work_tasks',
    'work_requirements',
    'work_batches',
    'work_artifacts',
    'work_counters',
    'work_links',
    'work_journal',
    'chat_entries',
    'chat_deliveries',
    'chat_read',
    'chat_drafts',
    'chat_asks',
    'agent_bots',
    'agent_turns',
    'agent_session_messages',
    'agent_session_state',
    'agent_turn_requests',
    'migration_history',
];

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));
    if (!existsSync(args.db)) throw new Error(`找不到库：${args.db}`);

    const sourceRoot = resolve(args.db, '..');
    const work = mkdtempSync(join(tmpdir(), 'diy2-verify-migration-'));
    const copyDb = join(work, 'diy2.db');

    const before = fingerprint(args.db);
    // APFS 克隆：`cp -c` 只在同一卷上有效，失败就退回普通拷贝（慢但一样对）
    try {
        execFileSync('cp', ['-c', args.db, copyDb]);
        if (existsSync(join(sourceRoot, 'sessions'))) {
            execFileSync('cp', ['-Rc', join(sourceRoot, 'sessions'), join(work, 'sessions')]);
        }
    } catch {
        cpSync(args.db, copyDb);
        if (existsSync(join(sourceRoot, 'sessions'))) {
            cpSync(join(sourceRoot, 'sessions'), join(work, 'sessions'), { recursive: true });
        }
    }

    console.log(`\n=== 迁移演练：${args.label}`);
    console.log(`源库   ${args.db}（${before}）`);
    console.log(`副本   ${copyDb}`);
    console.log(`步骤   代码里共 ${String(MIGRATION_STEPS.length)} 条迁移\n`);

    const pre = new DatabaseSync(copyDb, { readOnly: true });
    const beforeRows = new Map(TABLES.map((table) => [table, rowsOf(pre, table)]));
    const beforeVersion = (() => {
        const v = rowsOf(pre, 'migration_history');
        return v >= 0 ? v : rowsOf(pre, 'schema_migrations');
    })();
    pre.close();
    console.log(`迁移前：版本 ${String(beforeVersion)} 条`);
    for (const [table, n] of beforeRows) if (n >= 0) console.log(`  ${table.padEnd(20)} ${String(n)}`);

    const steps: MigrationStepEvent[] = [];
    const t0 = Date.now();
    const store = openStore(copyDb, {
        onMigrationStep: (event) => {
            steps.push(event);
            if (event.state === 'running') return;
            const parts = [event.state.padEnd(7), event.id.padEnd(32), event.title];
            if (event.changes !== undefined) parts.push(`changes=${String(event.changes)}`);
            if (event.note !== undefined) parts.push(`note=${event.note}`);
            if (event.durationMs !== undefined) parts.push(`${String(event.durationMs)}ms`);
            console.log(parts.join('  '));
        },
    });
    const elapsed = Date.now() - t0;

    console.log(`\n=== 迁移后（${String(elapsed)}ms）`);
    for (const table of TABLES) {
        const now = rowsOf(store.db, table);
        const was = beforeRows.get(table) ?? -1;
        const delta = was < 0 ? '（新增）' : now === was ? '' : `  ${String(was)} → ${String(now)}`;
        if (now >= 0) console.log(`  ${table.padEnd(20)} ${String(now).padEnd(6)}${delta}`);
    }

    console.log('\n=== 关键不变量');
    const orphan = store.db
        .prepare("SELECT COUNT(*) AS n FROM work_tasks WHERE project_id IS NULL OR length(project_id) = 0")
        .get() as { n: number };
    const oddStatus = store.db
        .prepare("SELECT COUNT(*) AS n FROM work_tasks WHERE status NOT IN ('open','closed')")
        .get() as { n: number };
    const rehoused = store.db
        .prepare("SELECT number, title FROM work_tasks WHERE project_id = 'proj:unsorted' ORDER BY number")
        .all() as Array<{ number: number; title: string }>;
    const findings = verifyDatabase({
        db: store.db,
    } as never);

    console.log(`  无归属任务         ${String(orphan.n)}`);
    console.log(`  非两态状态         ${String(oddStatus.n)}`);
    console.log(`  收容项目里的任务   ${String(rehoused.length)}${rehoused.length === 0 ? '' : '：' + rehoused.map((task) => `#${String(task.number)} ${task.title}`).join('、')}`);
    console.log(`  迁移自检           ${findings.length === 0 ? '干净' : findings.map((item) => `${item.level}:${item.check}×${String(item.count)}`).join('、')}`);
    store.db.close();

    const after = fingerprint(args.db);
    const untouched = after === before;
    console.log(`\n源库未被修改：${untouched ? '是' : `**否**（${before} → ${after}）`}`);

    const failed = steps.filter((step) => step.state === 'failed');
    const errors = findings.filter((item) => item.level === 'error');
    const ok = failed.length === 0 && errors.length === 0 && orphan.n === 0 && oddStatus.n === 0 && untouched;
    console.log(`\n结论：${ok ? '✅ 升级路径走得住' : '❌ 有问题（见上面几行）'}`);

    if (!args.keep) rmSync(work, { recursive: true, force: true });
    else console.log(`副本保留在 ${work}`);
    if (!ok) process.exitCode = 1;
}

await main();
