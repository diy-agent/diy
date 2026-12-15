// db-tracing.ts —— 给 `node:sqlite` 的 `DatabaseSync` 包一层**透明**的埋点（u34）。
//
// 为什么要包一层，而不是在调用点埋：
//   `db.ts` 里有 95 处 `db.prepare(...)` + 9 处 `db.exec(...)`，逐个加 `startChildSpan`
//   要改近百处，而且以后每新增一条查询都会**默默漏掉**埋点（这种「新代码天然不在观测里」
//   的埋点是所有观测系统烂掉的方式）。这里只改 `openStore` 里**建 db 的那一行**，
//   所有调用（含以后新增的）自动被覆盖。
//
// 为什么用 Proxy 而不是子类：
//   `DatabaseSync` 是 `node:sqlite` 的原生类，构造函数不可直接继承（native 构造器
//   需要 [[Construct]] 内部槽）；`Proxy` 对调用方是透明的，`instanceof DatabaseSync`
//   这些判断照样成立（`Store.db` 的类型仍是 `DatabaseSync`）。
//
// 埋什么、不埋什么：
//   · 埋：语句的**种类**（`select` / `insert` / `update` / `delete` / `pragma` / 其它）
//     与**耗时**。这两样足够回答「哪个查询慢」。
//   · 不埋：SQL 正文与参数。它们含用户数据（消息正文、路径），而出目录要过脱敏；
//     给的是「哪类语句慢」而不是「谁的哪句话进了库」。
//   · 只给**慢**的开子 span（见 `SLOW_DB_MS`）：一次请求里几百条点查，每一条都开 span
//     会把 trace 淹掉（真机 `chat.list` 一次上百条点查）。而观测要回答的是「慢在哪」。
//
// 开销（实测，20000~50000 次点查取最好值）：**raw 1.4µs/次 → 包装后 2.0µs/次**，
// 即每条查询多 ~0.5µs。绝对量可以忽略：`chat.list` 一次上百条 = 50µs；大规模迁移
// 本身就跑几百毫秒。**故意不再往下抠** —— 为 0.5µs 把代码写得更绕（比如缓存能否复用、
// 惰性挂载）不值得，那些改动自己会引入 bug。
//
// 与 turn 的关系：**必须显式判 active span**，不能指望 `startChildSpan` 自己不管。
// 它没 active span 时会照常 `tracer.startSpan` 起一个**根 span** —— 装配期 / 迁移期
// 那些查询就会冒出一堆没有会话身份的孤儿 trace（实测踩到，见 D4）。所以这里先看
// `trace.getSpan(context.active())`，没有就**只计时不开 span**。

import type { DatabaseSync } from 'node:sqlite';

import { context, trace } from '@opentelemetry/api';

import { startChildSpan } from '@diy-agent/agent';

/**
 * 慢查询阈值（毫秒）。
 *
 * 缺省 10ms：一次请求里大多数点查是 0~1ms，超过 10ms 的多半是缺索引或全表扫 ——
 * 那正是要看见的东西。调小会把 trace 淹掉（真机一次 `chat.list` 有上百条点查），
 * 调大则看不见「累积起来才慢」的那类。
 */
const DEFAULT_SLOW_DB_MS = 10;

export interface DbTracingOptions {
    /** 超过这个毫秒数才开 span（缺省 10） */
    slowMs?: number;
}

/**
 * 记一条「这条语句慢了」。
 *
 * 关键判断：**不在任何 span 里就什么都不做**。`startChildSpan` 在无 active span 时会
 * 照常起一个根 span（它只负责「挂到哪儿」，不负责「该不该有」），于是装配期的建表、
 * 迁移期的批量搬数据会各冒一条孤儿 trace。观测要的是「跑在某一轮里时的慢查询」，
 * 不是「整个进程生命周期里所有慢查询」。
 */
function noteSlowQuery(kind: string, startedAt: number, ms: number, slowMs: number): void {
    // 先比数字（绝大多数调用在这里就返回了），再碰 context —— 后者要查 AsyncLocalStorage
    if (ms < slowMs) return;
    if (trace.getSpan(context.active()) === undefined) return;
    /*
     * 起点**回拨**到查询真正开始的时刻（`startChildSpan` 的第四个参数）。
     *
     * 为什么必须这么干：查询跑完了才知道「它慢」，于是 span 只能在这时开、立即 end ——
     * 那它的 `duration` 就是 0，读的人会看到「diy2.db 慢 0ms」这种自相矛盾的数字。
     * 三个出口（内存环 / 落盘 / OTLP）的 `duration_ms` 都从 span 的 `startTime` 算，
     * 所以回拨起点就等于把真实耗时补回去了。
     */
    const span = startChildSpan(
        'diy2.db',
        { 'diy2.db.kind': kind, 'diy2.db.slow': true },
        undefined,
        hrTimeOf(startedAt),
    );
    span.setAttribute('diy2.db.ms', Math.round(ms));
    /*
     * 终点**也必须显式给**（同一个单调时钟口径）。
     *
     * SDK 的 `Span._getTime`：一旦 `startTime` 是调用方提供的（`_startTimeProvided`），
     * `end()` 不传参时就回退到 `Date.now()` —— 那是 epoch 毫秒，跟单调时钟口径的起点
     * 不在同一把尺子上，`duration` 会算出 1.7e9 秒这种荒唐值（实测值
     * `[1796827414, 474586145]`）。两边都传单调时钟的数才对得上。
     */
    span.end(hrTimeOf(performance.now()));
}

/**
 * 把 `performance.now()` 口径的起点换算成 OTel 要的 `[秒, 纳秒]`。
 *
 * ⚠️ 必须**放在 `performance.now()` 量级**，不能换成 epoch 绝对时间：
 * SDK 的 `Span._getTime()` 判据是「传进来的数 ≤ performance.now() 才算单调时钟」，
 * 而 `end()` 不传参时用的是单调时钟（`startTime + 已过毫秒`）。两边不同源的话
 * duration 就直接是 0（实测踩到：回了 epoch 时间，`duration` 算出来 0 并被判
 * 「start > end」）。起点传单调时钟的数、终点也用单调时钟的数，两者才在同一把尺子上。
 */
function hrTimeOf(startedAt: number): [number, number] {
    const seconds = Math.floor(startedAt / 1000);
    return [seconds, Math.round((startedAt - seconds * 1000) * 1_000_000)];
}

/** SQL 首词 → 语句种类（`WITH ... SELECT` 归到 select；认不出就是 `other`） */
function kindOf(sql: string): string {
    const head = /^\s*(?:--[^\n]*\n\s*)*([a-zA-Z]+)/.exec(sql)?.[1]?.toLowerCase() ?? '';
    if (head === 'with') {
        // CTE 的真实动作在 `)` 之后，粗判即可：有 select 就当查询
        return /\bselect\b/i.test(sql) ? 'select' : 'other';
    }
    if (head === 'select') return 'select';
    if (head === 'insert' || head === 'replace') return 'insert';
    if (head === 'update') return 'update';
    if (head === 'delete') return 'delete';
    if (head === 'pragma') return 'pragma';
    if (head === 'create' || head === 'alter' || head === 'drop') return 'ddl';
    return 'other';
}

/**
 * 把一条语句的每次执行包进「慢则开 span」的计时里。
 *
 * 为什么包的是**语句对象的方法**而不是 `db.prepare` 的返回值：
 * `prepare` 的产物会被缓存复用（`stmts.xxx ??= db.prepare(...)`），包在返回值上
 * 只包一次就够；但同一个语句对象可能被调用方到处 `.get()` / `.all()` —— 所以
 * 真正要包的是那三个执行方法。
 */
function instrumentStatement<R extends object>(statement: R, sql: string, slowMs: number): R {
    const kind = kindOf(sql);
    /*
     * 热路径上的取舍：`get` 会被**每次点查**走一遍（`chat.list` 一次上百条），
     * 所以这里不留 Map 查表、不留分支 —— 四个执行方法**在包装时就做好**，
     * `get` 里只是一次 `===` 比较链（实测比 Map.has 快一倍以上）。
     *
     * 代价：4 个闭包在 `prepare` 时一次做完（真机 `prepare` 远少于执行）。
     */
    const wrap = <T>(original: (...args: unknown[]) => T): ((...args: unknown[]) => T) => {
        return (...args: unknown[]): T => {
            const started = performance.now();
            try {
                return original.apply(statement, args);
            } finally {
                noteSlowQuery(kind, started, performance.now() - started, slowMs);
            }
        };
    };
    const get = wrap(statement['get' as keyof R] as unknown as (...args: unknown[]) => unknown);
    const all = wrap(statement['all' as keyof R] as unknown as (...args: unknown[]) => unknown);
    const run = wrap(statement['run' as keyof R] as unknown as (...args: unknown[]) => unknown);
    const iterate = wrap(statement['iterate' as keyof R] as unknown as (...args: unknown[]) => unknown);
    return new Proxy(statement, {
        get(target, property) {
            if (property === 'get') return get;
            if (property === 'all') return all;
            if (property === 'run') return run;
            if (property === 'iterate') return iterate;
            // 其余方法（`setReadBigInts` 之类）绑回 target：原生方法丢了 this 会报
            // `Illegal invocation`（同 `instrumentDb` 里的说明）。
            const value = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}

/**
 * 给一个 `DatabaseSync` 装上埋点（返回**新的**句柄，原对象不动）。
 *
 * 调用方把返回值当原来的 db 用即可 —— 类型不变，行为只在「慢查询多一根 span」。
 */
export function instrumentDb(db: DatabaseSync, options: DbTracingOptions = {}): DatabaseSync {
    const slowMs = options.slowMs ?? DEFAULT_SLOW_DB_MS;
    // 缓一份「拿到的已绑定方法」：每次 `get` 都现造闭包，对热路径上的 prepare 是白耗
    const bound = new Map<PropertyKey, unknown>();
    return new Proxy(db, {
        get(target, property) {
            if (bound.has(property)) return bound.get(property);
            // ⚠️ 必须取 target 上的原值，**不能** `Reflect.get(target, property, receiver)`：
            // 后者会把 receiver 传成 Proxy，原生方法拿到非原生 this 会报 `Illegal invocation`
            // （实测：`store.db.close()` 一调就炸）。
            const value = Reflect.get(target, property);
            if (property === 'prepare' && typeof value === 'function') {
                const wrapped = (sql: string, ...rest: unknown[]) => {
                    const statement = (value as (...args: unknown[]) => object).call(target, sql, ...rest);
                    return instrumentStatement(statement, sql, slowMs);
                };
                bound.set(property, wrapped);
                return wrapped;
            }
            if (property === 'exec' && typeof value === 'function') {
                const wrapped = (sql: string, ...rest: unknown[]) => {
                    const kind = kindOf(sql);
                    const started = performance.now();
                    try {
                        return (value as (...args: unknown[]) => unknown).call(target, sql, ...rest);
                    } finally {
                        // `exec` 在装配 / 迁移期用得最多（DDL），那些没有 active span
                        // ⇒ `noteSlowQuery` 直接返回，不会把装配期变成一片孤儿 trace
                        noteSlowQuery(kind, started, performance.now() - started, slowMs);
                    }
                };
                bound.set(property, wrapped);
                return wrapped;
            }
            // 其余方法（`close` / `prepare` 以外的）**绑回 target** 再交出去：
            // 原生方法被 `const close = db.close; close()` 这样调用会丢 this。
            return typeof value === 'function' ? value.bind(target) : value;
        },
    }) as DatabaseSync;
}
