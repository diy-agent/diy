// db-tracing.ts —— SQLite 慢查询的 otel 埋点（u34；2026-12-21 端口化后挂在 openDb 的 onQuery 上）。
//
// 以前包的是 DatabaseSync 的 Proxy（instrumentDb）；现在 `@diy-agent/sqlite` 的 openDb 把
// 「每条语句执行完」的钩子交出来（`{ kind, durationMs }`，**不带 SQL 正文**），这里只负责
// 「慢 → 在 active span 下开一根 `diy2.db` 子 span」。
//
// 判据（见 tests/db-tracing.test.ts）：
//   D1 慢才开 span（阈值缺省 10ms：一次请求里几百条点查，全开会把 trace 淹掉）
//   D2 span 带语句种类与耗时；duration 是真实耗时（起点回拨，不回拨会算 0）
//   D3 不埋 SQL 正文与参数（含用户数据）
//   D4 不在任何 span 里就不开（装配 / 迁移期不冒孤儿 trace）
//
// 开销：钩子在 openDb 的语句包装里（每条查询一次 performance.now 差值），~0.5µs/次；
// `noteSlowQuery` 先比数字再碰 context。

import { context, trace } from '@opentelemetry/api';

import { startChildSpan } from '@diy-agent/agent';
import type { DbQueryEvent } from '@diy-agent/sqlite';

/**
 * 慢查询阈值（毫秒）。
 *
 * 缺省 10ms：一次请求里大多数点查是 0~1ms，超过 10ms 的多半是缺索引或全表扫 ——
 * 那正是要看见的东西。调小会把 trace 淹掉（真机一次 `chat.list` 有上百条点查）。
 */
export const DEFAULT_SLOW_DB_MS = 10;

export interface DbTracingOptions {
    /** 超过这个毫秒数才开 span（缺省 10） */
    slowMs: number;
}

/**
 * 把 epoch 毫秒换算成 OTel 要的 `[秒, 纳秒]`。
 *
 * ⚠️ 必须是 **epoch 绝对时间**（不是 `performance.now()` 的单调数）：`FileSpanExporter`
 * 把 `span.startTime` 当作墙钟来生成 `at` 与按天文件名（`log/trace/<本地日期>.jsonl`）。
 * 单调数会被当成 1970 年的时间（实测 `log/trace/1970-01-01.jsonl`：一次慢查询 span 落进去，
 * 下一次跨天 prune 又把它当过期日志删掉）。起点/终点都用 epoch，`duration` 也对得上。
 */
function hrTimeOf(epochMs: number): [number, number] {
    const seconds = Math.floor(epochMs / 1000);
    return [seconds, Math.round((epochMs - seconds * 1000) * 1_000_000)];
}

/**
 * 造一个 `openDb({ onQuery })` 的观察者：超阈值且有 active span 时开一根 `diy2.db` 子 span。
 *
 * 为什么必须先看 active span：`startChildSpan` 在无 active span 时会照常起一个**根 span**
 * （它只负责「挂到哪儿」，不负责「该不该有」），于是装配期建表、迁移期批改会各冒一条孤儿
 * trace。观测要的是「跑在某一轮里的慢查询」，不是「进程生命周期里所有慢查询」。
 */
export function createSlowQueryObserver(options: DbTracingOptions): (event: DbQueryEvent) => void {
    const slowMs = options.slowMs;
    return (event: DbQueryEvent): void => {
        // 先比数字（绝大多数调用在这里就返回了），再碰 context —— 后者要查 AsyncLocalStorage
        if (event.durationMs < slowMs) return;
        if (trace.getSpan(context.active()) === undefined) return;
        const endedAt = Date.now();
        const startedAt = endedAt - event.durationMs;
        /*
         * 起点**回拨**到查询真正开始的时刻（`startChildSpan` 的第四个参数）。
         * 查询跑完了才知道「它慢」，于是 span 只能在这时开、立即 end —— 不回拨 duration
         * 就是 0（读的人会看到「diy2.db 慢 0ms」）。三个出口的 `duration_ms` 都从
         * span.startTime 算，所以回拨起点就等于把真实耗时补回去了。
         */
        const span = startChildSpan(
            'diy2.db',
            { 'diy2.db.kind': event.kind, 'diy2.db.slow': true },
            undefined,
            hrTimeOf(startedAt),
        );
        span.setAttribute('diy2.db.ms', Math.round(event.durationMs));
        // 终点也显式给（同一把 epoch 尺子）：见 hrTimeOf 的说明
        span.end(hrTimeOf(endedAt));
    };
}
