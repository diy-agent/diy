// otlp.ts —— 标准 OTel 出口的环境变量解析（trace 与 log 共用一页）。
//
// 主 app 只认标准 OTel 变量：`OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<信号>_ENDPOINT`
// + `OTEL_EXPORTER_OTLP_HEADERS` / `OTEL_EXPORTER_OTLP_<信号>_HEADERS`。
// 2026-12-24：Langfuse / Logfire / Bugsink 等外部服务的凭据、重试 spool、熔断与服务管理
// 都归 dev（dev 启动器负责把要用的出口拼成标准变量注入；主 app 不再知道任何外部服务名字）。

export type OtlpAuthSource = 'env' | 'none' | 'invalid';

export interface OtlpAuth {
    /** 直接交给 exporter 的头表；空对象 = 不带认证头 */
    readonly headers: Record<string, string>;
    readonly source: OtlpAuthSource;
    /** `source = invalid` 时的一句话原因（其余为空） */
    readonly problem?: string;
}

const NO_AUTH: OtlpAuth = { headers: {}, source: 'none' };

/**
 * 解析标准写法 `k=v,k2="v 2"`。
 *
 * 按 OTel 规范：逗号分隔、`=` 分键值、值可带双引号（引号内允许逗号）。
 * 解析不了的对**跳过而不是抛错** —— 观测是旁路，一个手抖的空格不该让 app 起不来。
 */
export function parseHeaderString(raw: string): Record<string, string> {
    const out: Record<string, string> = {};
    let rest = raw;
    while (rest.length > 0) {
        const eq = rest.indexOf('=');
        const comma = rest.indexOf(',');
        // 还没有 `=` 就先遇到 `,` ⇒ 这一对本身是坏的，丢掉继续
        if (eq === -1 || (comma !== -1 && comma < eq)) {
            rest = comma === -1 ? '' : rest.slice(comma + 1);
            continue;
        }
        const key = rest.slice(0, eq).trim();
        let value = rest.slice(eq + 1);
        if (value.startsWith('"')) {
            const close = value.indexOf('"', 1);
            if (close === -1) value = value.slice(1);
            else {
                const quoted = value.slice(1, close);
                rest = value.slice(close + 1);
                if (key !== '') out[key] = quoted;
                rest = rest.startsWith(',') ? rest.slice(1) : rest;
                continue;
            }
        }
        const nextComma = value.indexOf(',');
        const head = nextComma === -1 ? value : value.slice(0, nextComma);
        rest = nextComma === -1 ? '' : value.slice(nextComma + 1);
        if (key !== '') out[key] = head.trim();
    }
    return out;
}

/** 总 OTLP endpoint（去掉尾部斜杠）；空串当没给 */
export function otlpEndpointOf(env: NodeJS.ProcessEnv): string | undefined {
    const raw = env['OTEL_EXPORTER_OTLP_ENDPOINT']?.trim();
    return raw === undefined || raw === '' ? undefined : raw.replace(/\/+$/, '');
}

/** 某个信号的 endpoint（单信号变量优先于总变量；总变量按 OTel 规范补 `/v1/<signal>`） */
export function signalEndpointOf(env: NodeJS.ProcessEnv, signal: 'traces' | 'logs'): string | undefined {
    const specific = env[`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT`]?.trim();
    if (specific !== undefined && specific !== '') return specific.replace(/\/+$/, '');
    const base = otlpEndpointOf(env);
    return base === undefined ? undefined : `${base}/v1/${signal}`;
}

/** 标准 `OTEL_EXPORTER_OTLP_HEADERS` 解析出的头（不解析不出任何键值时给出 invalid 让启动行喊一声） */
export function resolveOtlpAuth(opts: {
    env?: NodeJS.ProcessEnv;
    signal?: 'traces' | 'logs';
}): OtlpAuth {
    const env = opts.env ?? process.env;
    const perSignalVar =
        opts.signal === undefined ? undefined : `OTEL_EXPORTER_OTLP_${opts.signal.toUpperCase()}_HEADERS`;
    const perSignal = perSignalVar === undefined ? undefined : env[perSignalVar];
    const fromEnv = perSignal?.trim() ?? env['OTEL_EXPORTER_OTLP_HEADERS']?.trim();
    if (fromEnv === undefined || fromEnv === '') return NO_AUTH;
    const headers = parseHeaderString(fromEnv);
    if (Object.keys(headers).length === 0) {
        return {
            headers: {},
            source: 'invalid',
            problem: `${perSignalVar ?? 'OTEL_EXPORTER_OTLP_HEADERS'} 解析不出任何键值`,
        };
    }
    return { headers, source: 'env' };
}
