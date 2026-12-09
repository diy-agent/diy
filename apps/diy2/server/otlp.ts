// otlp.ts —— 外部 OTLP 出口的**来源裁决**（trace 与 log 共用一页）。
//
// 为什么单独一页：`trace.ts` 与 `log.ts` 都要「给个 endpoint 就多一条外部出口」，
// 认证头的来源规则必须只有一处 —— 否则两条出口各读一套来源，
// 就会出现「trace 进了、log 401」这种查起来最费劲的偏差。
//
// 只回答两个问题，不判断「要不要开出口」（那是各自开关的事）：
//   1. endpoint 是谁 —— 标准 `OTEL_EXPORTER_OTLP_ENDPOINT`
//   2. 认证头是什么 —— 三级优先：
//        a. `OTEL_EXPORTER_OTLP_HEADERS`（标准 OTel 写法，`k=v,k2=v2`）：CI / 临时实验
//        b. `<home>/logfire.json` 的 `{ "token": "…" }`：长期实例
//           —— 与 `model.yaml` 同根，不进仓、不进 shell history、不进 argv（`ps` 看不见）
//        c. 都没有 ⇒ 不带认证头（自建 collector 通常不需要）
//
// 为什么走文件而不是自有 `LOGFIRE_TOKEN` 之类的环境变量：diy2 的配置面是 argv
// （见 `./config` 的文件头），观测这类「这次怎么看」的开关才走环境；而 token 是**凭证**，
// 落在数据根里与 `model.yaml` 同级，才符合「数据根说了算」和「清 home 就清干净」。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 凭证文件名（在数据根下；与 `model.yaml` / `diy2.db` 同级） */
export const CREDENTIALS_FILE = 'logfire.json';
/** Langfuse 凭证文件（与 logfire.json 同体例：不进 argv / 不进 shell history） */
const LANGFUSE_FILE = 'langfuse.json';

/** 认出头从哪来 —— 只用于启动行里说一句人话，别让「为什么没认证」变成猜谜 */
export type OtlpAuthSource = 'env' | 'home' | 'langfuse' | 'none' | 'invalid';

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

/**
 * endpoint 规整：去掉尾部斜杠。没有就给 `undefined`（= 不开外部出口）。
 *
 * 不做校验（不要求 https，不猜区域）—— diy2 只管「用户给了就推过去」，
 * 认哪个后端是用户的事；替人猜后端比不推更坏。
 */
export function otlpEndpointOf(env: NodeJS.ProcessEnv, opts: { home?: string } = {}): string | undefined {
    const raw = env['OTEL_EXPORTER_OTLP_ENDPOINT']?.trim();
    if (raw !== undefined && raw !== '') return raw.replace(/\/+$/, '');
    // 没给标准变量，但给了 Langfuse 的账号 ⇒ 用它的 OTLP 端点（见 `langfuseEndpointOf`）
    return langfuseEndpointOf(env, opts.home);
}

/**
 * Langfuse 的 OTLP 端点，从 `LANGFUSE_*`（或 `<home>/langfuse.json`）推出来。
 *
 * 为什么要这一层：Langfuse 官方推荐的就是**这套环境变量**（它自己的 SDK 也读它们），
 * 多数人机器上早就配好了。要求人额外再手拼 `OTEL_EXPORTER_OTLP_ENDPOINT` + 一个 base64
 * 的 `Authorization` 头，等于让同一件事配两遍 —— 而且 base64 手拼极易错（漏 padding、
 * 多空格），错了以后症状是 401，而 401 在 exporter 里只会静默刷日志。
 *
 * 端点规则（2026-12-09 按官方文档核对）：`<base>/api/public/otel`，各区域只是域名不同
 * （`cloud` / `us.cloud` / `jp.cloud` / `hipaa.cloud`）。`LANGFUSE_HOST` 与 `LANGFUSE_BASE_URL`
 * 两个名字都认（官方 skill 里两个都在用）。
 */
function langfuseEndpointOf(env: NodeJS.ProcessEnv, home?: string): string | undefined {
    const creds = langfuseCredsOf(home ?? '', env);
    if (creds === undefined) return undefined;
    return `${creds.base}/api/public/otel`;
}

/**
 * Langfuse 凭证的来源：**环境变量**（官方那套）或 `<home>/langfuse.json`。
 *
 * 为什么还要文件：环境变量只对「自己 export 过的那棵进程树」可见 —— 别人的终端、
 * 一个已经跑着的实例、换个 shell 就都没了。而 secret 又不该进 shell history / 聊天记录。
 * 文件是第三个位置：不进 argv、不进 history，改一次全局生效（与 `<home>/logfire.json` 同体例）。
 *
 * 文件形状（三个都可以省，缺的从 env 补）：
 *   { "publicKey": "pk-lf-…", "secretKey": "sk-lf-…", "host": "https://jp.cloud.langfuse.com" }
 */
export function langfuseCredsOf(
    home: string,
    env: NodeJS.ProcessEnv = process.env,
): { publicKey: string; secretKey: string; base: string } | undefined {
    const fromFile = langfuseFileOf(home);
    const publicKey = env['LANGFUSE_PUBLIC_KEY']?.trim() ?? fromFile?.publicKey;
    const secretKey = env['LANGFUSE_SECRET_KEY']?.trim() ?? fromFile?.secretKey;
    const base = langfuseBaseOf(env) ?? fromFile?.host;
    if (publicKey === undefined || publicKey === '' || secretKey === undefined || secretKey === '') return undefined;
    if (base === undefined || base === '') return undefined;
    return { publicKey, secretKey, base };
}

/** 读 `<home>/langfuse.json`（读不了 / 形状不对都给 undefined —— 那都是正常状态） */
function langfuseFileOf(home: string): { publicKey?: string; secretKey?: string; host?: string } | undefined {
    let raw: string;
    try {
        // sync-io-ok: 进程装配窗口一次性读凭证（与 tokenFromHome 同一处、同一理由）
        raw = readFileSync(join(home, LANGFUSE_FILE), 'utf8');
    } catch {
        return undefined;
    }
    try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null) return undefined;
        const record = parsed as Record<string, unknown>;
        const pick = (key: string): string | undefined => {
            const value = record[key];
            return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
        };
        const out: { publicKey?: string; secretKey?: string; host?: string } = {};
        const publicKey = pick('publicKey');
        const secretKey = pick('secretKey');
        const host = pick('host');
        if (publicKey !== undefined) out.publicKey = publicKey;
        if (secretKey !== undefined) out.secretKey = secretKey;
        if (host !== undefined) out.host = host;
        return out;
    } catch {
        return undefined;
    }
}

/** Langfuse 的 base（去尾部斜杠）；两个变量名都认 */
function langfuseBaseOf(env: NodeJS.ProcessEnv): string | undefined {
    const raw = env['LANGFUSE_BASE_URL']?.trim() || env['LANGFUSE_HOST']?.trim();
    return raw === undefined || raw === '' ? undefined : raw.replace(/\/+$/, '');
}



/**
 * 按 OTel 的「每个信号可单独覆盖」补齐：`…_TRACES_ENDPOINT` / `…_LOGS_ENDPOINT` 优先于总 endpoint
 *
 * @param opts.home 数据根；给了就读 `<home>/langfuse.json`（凭证只写文件、不 export 的场景）
 */
export function signalEndpointOf(
    env: NodeJS.ProcessEnv,
    signal: 'traces' | 'logs',
    opts: { home?: string } = {},
): string | undefined {
    const specific = env[`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT`]?.trim();
    if (specific !== undefined && specific !== '') return specific.replace(/\/+$/, '');
    const base = otlpEndpointOf(env, opts);
    return base === undefined ? undefined : `${base}/v1/${signal}`;
}

/** 读 `<home>/logfire.json` 的 `token` 字段；读不了 / 没有 / 形状不对都给 `undefined` */
function tokenFromHome(home: string): string | undefined {
    let raw: string;
    try {
        // sync-io-ok: 进程装配窗口（任何请求之前）一次性读凭证；改 async 要把 installAppLog / installTracing 变 async 并波及两个入口与测试
        raw = readFileSync(join(home, CREDENTIALS_FILE), 'utf8');
    } catch {
        return undefined; // 没这个文件是正常状态（大多数人不接外部后端）
    }
    try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null) return undefined;
        const token = (parsed as Record<string, unknown>)['token'];
        return typeof token === 'string' && token.trim() !== '' ? token.trim() : undefined;
    } catch {
        return undefined;
    }
}

/**
 * 认证头裁决。
 *
 * @param opts.home 数据根（凭证文件位置）
 * @param opts.env  环境快照（测试注入；缺省 `process.env`）
 */
export function resolveOtlpAuth(opts: {
    home: string;
    env?: NodeJS.ProcessEnv;
    /** 单信号头优先（OTel 规范）：`OTEL_EXPORTER_OTLP_TRACES_HEADERS` / `_LOGS_HEADERS` */
    signal?: 'traces' | 'logs';
}): OtlpAuth {
    const env = opts.env ?? process.env;

    const perSignalVar =
        opts.signal === undefined ? undefined : `OTEL_EXPORTER_OTLP_${opts.signal.toUpperCase()}_HEADERS`;
    const perSignal = perSignalVar === undefined ? undefined : env[perSignalVar];
    const fromEnv = perSignal?.trim() ?? env['OTEL_EXPORTER_OTLP_HEADERS']?.trim();
    if (fromEnv !== undefined && fromEnv !== '') {
        const headers = parseHeaderString(fromEnv);
        // 写了但一个键都没解析出来 = 手抖；明说，不静默退回 home 文件（否则人会以为 env 生效了）
        if (Object.keys(headers).length === 0) {
            return {
                headers: {},
                source: 'invalid',
                problem: `${perSignalVar ?? 'OTEL_EXPORTER_OTLP_HEADERS'} 解析不出任何键值`,
            };
        }
        return { headers, source: 'env' };
    }

    const token = tokenFromHome(opts.home);
    if (token !== undefined) return { headers: { Authorization: token }, source: 'home' };

    // Langfuse 的 Basic 头（HTTP Basic：base64("<publicKey>:<secretKey>")）。
    // 放在最后：显式的 OTEL_*_HEADERS 永远优先 —— 那才是标准变量，人写了就是要它生效。
    const langfuse = langfuseCredsOf(opts.home, env);
    if (langfuse !== undefined) {
        return {
            headers: {
                Authorization: `Basic ${Buffer.from(`${langfuse.publicKey}:${langfuse.secretKey}`, 'utf8').toString('base64')}`,
                // Langfuse 要求带上这个版本头（官方文档的示例里就有）
                'x-langfuse-ingestion-version': '4',
            },
            source: 'langfuse',
        };
    }

    return NO_AUTH;
}

/**
 * 一个**具体的出口**：算好的地址 + 算好的头。
 *
 * 为什么需要这个类型（2026-12-09 用户裁「改 diy2 支持多出口」）：以前所有裁决都收敛成
 * 「一个 endpoint + 一组头」，于是「同时推 Langfuse 和 Logfire」在结构上就表达不出来。
 * OTel SDK 那边本来就支持多个 `spanProcessors`（本地文件 / console 早就各占一条），
 * 所以缺的只是配置层不会**收集**。
 */
export interface OtlpExport {
    /** 人认得的名字，进启动行与 `traces status`：`explicit` / `langfuse` / `logfire` */
    readonly name: string;
    /** 完整信号地址（已拼 `/v1/traces` 那一段） */
    readonly endpoint: string;
    readonly headers: Record<string, string>;
    readonly authSource: OtlpAuthSource;
}

/** `<home>/logfire.json` 里除 `token` 之外还认哪些键 */
interface LogfireFile {
    token?: string;
    /** 可选：Logfire 的端点。给了它才能与别的后端**同时**推（否则端点取自 OTEL_*，只能有一个） */
    endpoint?: string;
}

function logfireFileOf(home: string): LogfireFile | undefined {
    let raw: string;
    try {
        // sync-io-ok: 进程装配窗口一次性读凭证（与 tokenFromHome 同一处、同一理由）
        raw = readFileSync(join(home, CREDENTIALS_FILE), 'utf8');
    } catch {
        return undefined;
    }
    try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null) return undefined;
        const record = parsed as Record<string, unknown>;
        const out: LogfireFile = {};
        const token = record['token'];
        const endpoint = record['endpoint'];
        if (typeof token === 'string' && token.trim() !== '') out.token = token.trim();
        if (typeof endpoint === 'string' && endpoint.trim() !== '') out.endpoint = endpoint.trim();
        return out;
    } catch {
        return undefined;
    }
}

/**
 * 把**所有配好了的**出口收齐（而不是像 `signalEndpointOf` 那样择一）。
 *
 * 三条来源，各自独立：
 *   1. `explicit` —— 标准的 `OTEL_EXPORTER_OTLP[_<SIGNAL>]_ENDPOINT`（+ 同名 HEADERS）
 *   2. `langfuse` —— `<home>/langfuse.json`（端点由 host 推出来，头是 Basic）
 *   3. `logfire`  —— `<home>/logfire.json` 里**同时有** `token` 与 `endpoint` 时才算一条独立出口
 *
 * ⚠️ 向后兼容的那个坑：老配置是「`OTEL_EXPORTER_OTLP_ENDPOINT` 给端点 +
 * `logfire.json` 只给 token」—— 那时 token 是**显式出口的头**。所以 logfire.json
 * 没有 `endpoint` 字段时**不当独立出口**，仍按老语义（见 `resolveOtlpAuth`）。
 *
 * 顺序 = 优先级（显式 > langfuse > logfire）；去重按 endpoint（同地址不重复推）。
 */
export function otlpExportsOf(opts: {
    home: string;
    env?: NodeJS.ProcessEnv;
    signal: 'traces' | 'logs';
}): OtlpExport[] {
    const env = opts.env ?? process.env;
    const signal = opts.signal;
    const out: OtlpExport[] = [];
    const seen = new Set<string>();
    const push = (item: OtlpExport): void => {
        if (item.endpoint === '' || seen.has(item.endpoint)) return;
        seen.add(item.endpoint);
        out.push(item);
    };

    // ① 显式（标准变量）。**必须真的是显式**：`signalEndpointOf` 在没有 OTEL_* 时会
    //    fallback 到 Langfuse 的端点，直接用它会把「langfuse 那条」误标成 explicit，
    //    而且显式变量存在时又会把 langfuse 那条吞掉（实测两种都踩到）。
    const explicitSpecific = env[`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT`]?.trim();
    const explicitBase = env['OTEL_EXPORTER_OTLP_ENDPOINT']?.trim();
    const explicitEndpoint = (() => {
        if (explicitSpecific !== undefined && explicitSpecific !== '') return explicitSpecific.replace(/\/+$/, '');
        if (explicitBase !== undefined && explicitBase !== '') {
            const base = explicitBase.replace(/\/+$/, '');
            return `${base}/v1/${signal}`;
        }
        return undefined;
    })();
    if (explicitEndpoint !== undefined) {
        const auth = resolveOtlpAuth({ home: opts.home, env, signal });
        push({ name: 'explicit', endpoint: explicitEndpoint, headers: auth.headers, authSource: auth.source });
    }

    // ② Langfuse（自己一套凭证 ⇒ 自己一条出口）。**无条件尝试** —— 显式变量指向别处时
    //    它照样要推（「显式给了 Jaeger 就不能推 Langfuse」是错的）；同地址的重复由 `push` 去重。
    const langfuse = langfuseCredsOf(opts.home, env);
    if (langfuse !== undefined) {
        push({
            name: 'langfuse',
            // 端点固定按官方规则推（`<base>/api/public/otel`）；**不**吃
            // `OTEL_EXPORTER_OTLP_<信号>_ENDPOINT` —— 那是给显式出口的，借过来会把两个后端搞混
            endpoint: `${langfuse.base}/api/public/otel/v1/${signal}`,
            headers: {
                Authorization: `Basic ${Buffer.from(`${langfuse.publicKey}:${langfuse.secretKey}`, 'utf8').toString('base64')}`,
                'x-langfuse-ingestion-version': '4',
            },
            authSource: 'langfuse',
        });
    }

    // ③ Logfire（只有**自带 endpoint** 时才算独立出口）
    const logfire = logfireFileOf(opts.home);
    if (logfire?.token !== undefined && logfire.endpoint !== undefined) {
        const base = logfire.endpoint.replace(/\/+$/, '');
        push({
            name: 'logfire',
            endpoint: `${base}/v1/${signal}`,
            headers: { Authorization: logfire.token },
            authSource: 'home',
        });
    }

    return out;
}
