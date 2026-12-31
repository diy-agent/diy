#!/usr/bin/env node
// scripts/check-migration-gate.mjs —— **产物态**端到端：启动闸门真的走对了吗？
//
// 为什么要它（2026-11-27 事故）：那天迁移卡死的两根因都在**产物态**才出现 ——
// ① `spawn` 的是 `tsx migrate-worker.ts`，而发布产物里既没有 tsx 也没有 .ts；
// ② 前端不等 SSE `onopen` 就 POST start，瞬时错误没人接。
// 这两条在源码态（`./sha.sh dev` / 单测）全绿，`./sha.sh build` 之后才炸。
// 于是把人真正会看到的路径写成可重复的检查：**构建产物 + 真服务 + 真 HTTP**。
//
// 三个场景（数据根用临时目录，不碰任何真实库）：
//   A 老库（文件在、还没跑过迁移）：启动 → mode=migrate（0/18）；迁移态其它 API 一律 503；
//      POST /api/migrate/start → 子进程真跑完 → mode=ready，页面 200
//      —— 用「空文件」而不是「目录里什么都没有」：后者连 readOnly 都打不开（探针按「交给真 app 报错」
//      处理），那是**全新安装**路径，不是闸门要管的老库。
//   B 缺一条记账：mode=migrate，且那一项在 plan 里 recorded=false（真待迁移才拦）
//   C 全齐：mode=ready，页面 200（已迁完的库不许再落迁移页）
//
// 跳过：产物没构建（缺 build/prod/{server,web}）→ 直接说「跳过」，不假装通过。
// 代价：约 6~10 秒（起三次服务 + 跑一次全量迁移）。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'apps/diy');
const SERVER = path.join(APP, 'build/prod/server/index.mjs');
const WEB = path.join(APP, 'build/prod/web');

if (!existsSync(SERVER) || !existsSync(WEB)) {
    console.log('· 产物未构建（apps/diy/build/prod），跳过迁移闸门 e2e（./sha.sh build 之后再跑）');
    process.exit(0);
}

// ── 输入没变就跳过（2026-11-29，##48）──
//
// 这一段 e2e 要起三次真服务 + 跑一次全量迁移，约 10s —— 是全量 check 里最长的一块，
// 而它的结论完全由「产物 + 相关源码」决定：两者一个字节没变，重跑必然同一个结果。
// 所以把这两棵树的 (路径, size, mtimeMs) 汇总成一个指纹存进 node_modules/.cache，
// 指纹命中就跳过（打印原因）；想强制重跑用 `--force`。
// 判据没有放宽：源码改了但没重建 → 源码指纹变了 → 照样跑（正好能抓到「产物与源码不一致」）。
const CACHE = path.join(ROOT, 'node_modules/.cache/migration-gate.stamp');
const FORCE = process.argv.includes('--force');

function treeFingerprint(hash, dir) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            treeFingerprint(hash, full);
        } else if (entry.isFile()) {
            const st = statSync(full);
            hash.update(path.relative(ROOT, full));
            hash.update(String(st.size));
            hash.update(String(st.mtimeMs));
        }
    }
}

const fingerprint = createHash('sha256');
for (const dir of [path.join(APP, 'build/prod'), path.join(APP, 'server'), path.join(APP, 'src')]) {
    treeFingerprint(fingerprint, dir);
}
const want = fingerprint.digest('hex');
if (!FORCE && existsSync(CACHE) && readFileSync(CACHE, 'utf8').trim() === want) {
    console.log('· 产物与源码指纹未变，跳过迁移闸门 e2e（想重跑加 --force）');
    process.exit(0);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 等一个端口空出来：内核分配后立刻释放，保证端口是「刚才没人用」的 */
async function freePort() {
    const net = await import('node:net');
    return await new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

async function getJson(url, init) {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(5000) });
    const text = await response.text();
    let body;
    try {
        body = JSON.parse(text);
    } catch {
        body = text.slice(0, 200);
    }
    return { status: response.status, body };
}

/** 起一个服务并在它「能答 /api/info」之后返回句柄 */
async function startServer(home) {
    const port = await freePort();
    const child = spawn(process.execPath, [SERVER, '--mode', 'development', '--launch', 'staging', '--home', home, '--port', String(port)], {
        cwd: APP,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, NO_COLOR: '1' },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += String(chunk)));
    child.stderr.on('data', (chunk) => (output += String(chunk)));
    const base = `http://127.0.0.1:${String(port)}`;

    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    for (let i = 0; i < 120; i++) {
        if (child.exitCode !== null) break;
        try {
            const { status } = await getJson(`${base}/api/info`);
            if (status === 200) return { base, child, exited, output: () => output };
        } catch {
            /* 还没起来 */
        }
        await sleep(250);
    }
    child.kill('SIGKILL');
    throw new Error(`服务没起来（${home}）：\n${output.slice(-1500)}`);
}

async function stopServer(handle) {
    if (handle.child.exitCode === null) handle.child.kill('SIGTERM');
    await Promise.race([handle.exited, sleep(5000)]);
    if (handle.child.exitCode === null) handle.child.kill('SIGKILL');
}

/** 等 mode 变成期望值（迁移是异步子进程，必须轮询） */
async function waitMode(base, want, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        const { body } = await getJson(`${base}/api/migrate/state`);
        last = body;
        if (body?.mode === want) return body;
        await sleep(300);
    }
    throw new Error(`等 mode=${want} 超时，最后是 ${JSON.stringify(last).slice(0, 400)}`);
}

const failures = [];
function check(name, ok, detail) {
    if (ok) {
        console.log(`  ✓ ${name}`);
    } else {
        console.log(`  ✗ ${name}${detail === undefined ? '' : ` —— ${detail}`}`);
        failures.push(name);
    }
}

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'diy-gate-e2e-'));
try {
    // ── A 全空：第一次启动 → 迁移页 → 跑完 → 主界面 ──────────────────────
    console.log('A 老库（有文件、没迁移）：第一次启动');
    const homeA = path.join(tmpRoot, 'a');
    mkdirSync(homeA, { recursive: true });
    new DatabaseSync(path.join(homeA, 'diy.db')).close(); // 空 SQLite 文件 = 还没跑过任何迁移的老库
    const serverA = await startServer(homeA);
    try {
        const state = await getJson(`${serverA.base}/api/migrate/state`);
        check(
            '老库进迁移态（自动开始，不用点按钮）',
            state.body?.mode === 'migrate' || state.body?.mode === 'ready',
            JSON.stringify(state.body).slice(0, 200),
        );
        if (state.body?.mode === 'migrate') {
            check('老库版本 0/N（或已进入切换）', state.body?.version?.applied === 0 || state.body?.switching === true, JSON.stringify(state.body?.version));
            check('迁移态报 autoStart=true', state.body?.autoStart === true, JSON.stringify(state.body));
            check(
                '迁移自动在跑（不点按钮）',
                state.body?.running === true || state.body?.switching === true,
                JSON.stringify({ running: state.body?.running, switching: state.body?.switching }),
            );
            check(
                '迁移态其它 API 一律 503',
                (await getJson(`${serverA.base}/api/rooms`)).status === 503,
                `got ${String((await getJson(`${serverA.base}/api/rooms`)).status)}`,
            );
            // POST start 幂等：已在跑时 202 {ok:true, started:false}，不报错也不另起子进程
            const started = await fetch(`${serverA.base}/api/migrate/start`, { method: 'POST' });
            check('POST start 幂等被接受', started.status === 202, `got ${String(started.status)}`);
        } else {
            console.log('  · 迁移在首次探活前已完成（自动开始太快）→ 空窗检查由单测 migrate-auto 钉住');
        }

        // 换 app 的空窗（2026-11-29 用户报的那个 bug）：
        // 迁移跑完到真 app 装配好之间，`/api/migrate/state` 仍由迁移态回答。
        // 这段时间**必须**报「已经迁完 + switching」，绝不能还是开始前的快照（26/27）——
        // 页面据此会显示「开始迁移」，点了打在一个已迁完的库上（=「点了没反应」）。
        let sawSwitching = false;
        let sawWindow = false;
        let stale = null;
        // 预算按**墙钟**封顶而不是采样次数（2026-12-09 换 Linux CI 时踩到）：原先写
        //   `for (let i = 0; i < 600; i++) { …; if (body.running === true) continue; … }
        // 而 `continue` 那条**不 sleep** —— 于是一圈就等于一次 HTTP 往返，预算实际是「600 个往返」。
        // 本机（macOS）一圈 ~3.8ms、迁移跑 1.3s，刚好在 600 圈内看到空窗；Linux CI 上往返更快、
        // 迁移更慢，600 圈在迁移**还没跑完**时就烧完了 ⇒ 循环退出，sawSwitching 永远 false，
        // 而 `stale === null` 同时变成**假通过**（根本没采到空窗的样，不是「没除旧快照」）。
        // 所以：① 按时间封顶；② running 期间也要 sleep（别拿 HTTP 当忙轮询）；
        //        ③ 采不到空窗时要说出来（sawWindow），不能默默当成通过。
        if (state.body?.mode === 'migrate') {
            const deadline = Date.now() + 120_000;
            while (Date.now() < deadline) {
                const { body } = await getJson(`${serverA.base}/api/migrate/state`);
                if (body?.mode !== 'migrate') break;
                if (body.running === true) {
                    await sleep(20);
                    continue;
                }
                // 子进程已结束、真 app 还没换好 —— 这才是那条「空窗」
                sawWindow = true;
                if (body.version?.applied !== body.version?.total) {
                    stale = body.version;
                    break;
                }
                if (body.switching === true) sawSwitching = true;
                await sleep(20);
            }
            check('空窗里不返回陈旧快照', stale === null && sawWindow, sawWindow ? `applied/total = ${JSON.stringify(stale)}` : '没采到空窗样本，本条无从判定');
            check(
                '空窗里明确报 switching',
                sawSwitching,
                sawWindow
                    ? '空窗内没报过 switching=true'
                    : '没采到「已迁完、还没换好」的样本（窗口短于 20ms 采样间隔？）—— 量不到不等于通过',
            );
        }

        const ready = await waitMode(serverA.base, 'ready');
        check('迁完自动换成真 app', ready.mode === 'ready');
        check('主界面可访问', (await getJson(`${serverA.base}/`)).status === 200);
    } finally {
        await stopServer(serverA);
    }

    const migrated = path.join(homeA, 'diy.db');
    check('迁移后库文件在', existsSync(migrated));

    // ── C 全齐：已迁完的库不许再落迁移页（这次的病根）────────────────────
    console.log('C 已迁完的库：再启动');
    const homeC = path.join(tmpRoot, 'c');
    cpSync(homeA, homeC, { recursive: true });
    const serverC = await startServer(homeC);
    try {
        const state = await getJson(`${serverC.base}/api/migrate/state`);
        check('已迁完 → 直接 ready', state.body?.mode === 'ready', JSON.stringify(state.body).slice(0, 200));
        check('已迁完 → 页面 200', (await getJson(`${serverC.base}/`)).status === 200);
    } finally {
        await stopServer(serverC);
    }

    // ── B 真缺一条：自动开迁并补回（不用点按钮）──────────────────────────────
    console.log('B 删一条记账：真缺迁移');
    const homeB = path.join(tmpRoot, 'b');
    cpSync(homeA, homeB, { recursive: true });
    const raw = new DatabaseSync(path.join(homeB, 'diy.db'));
    // 选幂等的 020-turn-facts（CREATE TABLE IF NOT EXISTS）：删记账后重跑安全
    raw.prepare("DELETE FROM migration_history WHERE id = 'turn-facts'").run();
    raw.close();
    const serverB = await startServer(homeB);
    try {
        const state = await getJson(`${serverB.base}/api/migrate/state`);
        check(
            '真缺一条 → 迁移态（自动开始）',
            state.body?.mode === 'migrate' || state.body?.mode === 'ready',
            JSON.stringify(state.body).slice(0, 200),
        );
        // 小库上迁移可能「毫秒级完成」：这时 /api/migrate/state 返回的是迁完那一刻拍的 finalSnapshot
        // （mode 仍报 'migrate'，但 missing 已重读为 []、switching=true）—— 不能再断言 missing 里有它；
        // 只有迁移还在跑（switching !== true）时，missing 才是对照的「待迁清单」。
        if (state.body?.mode === 'migrate' && state.body?.switching !== true) {
            const missing = (state.body?.missing ?? []).find((entry) => entry.id === 'turn-facts');
            check('刚删的那条在 missing 里', missing !== undefined, JSON.stringify(state.body?.missing));
        }
        await waitMode(serverB.base, 'ready', 60_000);
        const after = new DatabaseSync(path.join(homeB, 'diy.db'));
        try {
            const row = after.prepare("SELECT COUNT(*) AS n FROM migration_history WHERE id = 'turn-facts'").get();
            check('缺的记账已自动补回（不需要点按钮）', row?.n === 1, JSON.stringify(row));
        } finally {
            after.close();
        }
    } finally {
        await stopServer(serverB);
    }
} catch (error) {
    failures.push(`异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
    rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures.length > 0) {
    console.error(`\n✗ 迁移闸门 e2e 失败 ${String(failures.length)} 项：`);
    for (const item of failures) console.error(`  · ${item}`);
    process.exit(1);
}
// 通过之后才记指纹：失败不留指纹，下次必然重跑
try {
    mkdirSync(path.dirname(CACHE), { recursive: true });
    writeFileSync(CACHE, `${want}\n`);
} catch {
    /* 缓存写不了不影响结论 */
}
console.log('\n✓ 迁移闸门 e2e 通过（老库自动迁 / 迁完直进 / 缺记账自动补）');