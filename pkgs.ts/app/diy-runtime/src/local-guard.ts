// local-guard.ts —— 本机 HTTP / WS 服务的访问校验与安全响应头（批 13 / u48）。
//
// 为什么要这层：服务只绑 `127.0.0.1`，但浏览器里任意网页都能对 `http://127.0.0.1:<port>`
// 发跨站请求、连 `ws://127.0.0.1:<port>/rpc`（生产端口固定 5192 时更甚）。
// 本机进程之间按「同用户 = 可信」处理，浏览器来源则不可信 —— 所以用 Host / Origin 白名单
// 把浏览器跨站与 DNS rebinding 挡掉（**不加 token**：token 会破坏 `diy web` 浏览器直开与
// CLI / 脚本的 Node fetch，2026-12-28 拍板本轮不做）。
//
// 规则：
//   · Host 必须 ∈ {127.0.0.1:<port>, localhost:<port>, [::1]:<port>}，port = 实际监听端口
//     （取自连接本身的 `req.socket.localPort`，不靠外面传，测试临时端口也准）；
//   · 有 Origin 时必须等于 `http://{同一个 Host}`，否则 403；没有 Origin 放行
//     （CLI / Node fetch / 同用户本机进程）；
//   · WS `/rpc` upgrade 走同一判据；
//   · 响应带 nosniff + X-Frame-Options DENY + CSP（frame-ancestors 'none' / base-uri 'none' /
//     object-src 'none'；style-src 允 'unsafe-inline'）。

import { realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Duplex } from 'node:stream';

/** 允许的 Host 主机名（小写；IPv6 带方括号） */
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * CSP 口令。
 *
 * 为什么 script-src 带 `'unsafe-inline'` 与 `'unsafe-eval'`：
 *   · dev 下 vite + @vitejs/plugin-react 会在 index.html 注入内联的 react-refresh preamble；
 *   · opt-in 的 `page.eval`（agent-ui/src/page-eval.ts）用 `AsyncFunction` 执行页面脚本，
 *     没有 `'unsafe-eval'` 会被浏览器直接拒；
 *   · 本行的主要目的是禁被嵌帧 / 禁 base 注入 / 禁插件对象，并限制脚本只能来自同源，
 *     不是内容安全沙箱（同用户本机进程本来就可信）。
 * connect-src 显式放本机 ws（同源 WS 与 http 不同 scheme），其它外连一律只认 'self'。
 */
export const LOCAL_CSP = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "connect-src 'self' ws://127.0.0.1:* ws://localhost:* ws://[::1]:*",
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'self'",
].join('; ');

export type LocalGuardResult = { ok: true } | { ok: false; reason: string };

/** 这条连接实际落在哪个本地端口上（取不到 = null，例如手造的假 req） */
export function localPortOf(req: Pick<IncomingMessage, 'socket'>): number | null {
    const port = req.socket?.localPort;
    return typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/**
 * 校验一条 HTTP 请求的来源（Host + Origin）。
 *
 * 只读 headers 与 socket.localPort，不改 req / res —— WS upgrade 也直接复用它。
 */
export function checkLocalRequest(req: Pick<IncomingMessage, 'headers' | 'socket'>): LocalGuardResult {
    const rawHost = req.headers.host;
    if (typeof rawHost !== 'string' || rawHost.trim() === '') {
        return { ok: false, reason: '缺少 Host 头' };
    }
    const host = rawHost.trim().toLowerCase();
    const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(host);
    if (match === null) return { ok: false, reason: 'Host 头不合法' };
    const hostname = match[1] ?? '';
    const hostPort = match[2] === undefined ? null : Number.parseInt(match[2], 10);
    if (!LOOPBACK_HOSTNAMES.has(hostname)) {
        return { ok: false, reason: '只接受本机地址（127.0.0.1 / localhost / [::1]）' };
    }
    const expectedPort = localPortOf(req);
    if (hostPort !== null && (hostPort <= 0 || hostPort >= 65536)) {
        return { ok: false, reason: 'Host 端口不合法' };
    }
    if (expectedPort !== null && hostPort !== expectedPort) {
        return { ok: false, reason: 'Host 端口与本实例监听端口不一致' };
    }
    if (expectedPort !== null && hostPort === null && expectedPort !== 80) {
        return { ok: false, reason: 'Host 缺少端口' };
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
        // 浏览器发 WS / POST 时会带 Origin；没有 Origin 的是非浏览器（CLI / Node fetch）→ 放行。
        // http 默认端口 80 的 Origin 会被浏览器省略，这里按同一口径归一。
        const normalizedOrigin = typeof origin === 'string' ? origin.trim().toLowerCase() : '';
        const expectedOrigin = `http://${host.replace(/:80$/, '')}`;
        if (normalizedOrigin !== expectedOrigin) {
            return { ok: false, reason: 'Origin 不是本实例同源地址' };
        }
    }
    return { ok: true };
}

/** 给响应加安全头（在所有处理器写头之前调用；处理器自己 writeHead 会与之合并） */
export function applyLocalSecurityHeaders(res: ServerResponse): void {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('content-security-policy', LOCAL_CSP);
    res.setHeader('referrer-policy', 'no-referrer');
}

/**
 * HTTP 请求的统一校验 + 安全头。
 *
 * @returns true = 放行（安全头已挂好）；false = 已回 403（调用方直接 return）
 */
export function guardLocalRequest(
    req: Pick<IncomingMessage, 'headers' | 'socket'>,
    res: ServerResponse,
): boolean {
    applyLocalSecurityHeaders(res);
    const result = checkLocalRequest(req);
    if (result.ok) return true;
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ error: `禁止访问：${result.reason}` }));
    return false;
}

/**
 * 路径 `target` 是否落在 `root` 之内（含等于；按解析后的绝对路径判，`..` 已归一）。
 *
 * 例：`/a/b` 在 `/a` 内；`/a/bc` 不在 `/a` 内（防前缀误判）。
 */
export function isPathInside(root: string, target: string): boolean {
    const rel = relative(resolve(root), resolve(target));
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isPathInsideAny(roots: readonly string[], target: string): boolean {
    return roots.some((root) => isPathInside(root, target));
}

/**
 * `target` 是否落在任一允许根之内（/api/open-director 的范围闸，批 13 / u48）。
 *
 * 先按字面路径判（挡 `..` / 前缀误判），再对存在的路径按 realpath 判 ——
 * 防止「根内的软链指向根外」。
 * 目标还不存在时只做字面判定：调用方（openDirectoryOf）会给出「路径不存在或读不了」。
 */
export async function isPathWithinRoots(target: string, roots: readonly string[]): Promise<boolean> {
    const resolvedTarget = resolve(target);
    if (!isPathInsideAny(roots, resolvedTarget)) return false;
    let realTarget: string;
    try {
        realTarget = await realpath(resolvedTarget);
    } catch {
        return true;
    }
    const realRoots: string[] = [];
    for (const root of roots) {
        try {
            realRoots.push(await realpath(root));
        } catch {
            // 根不存在（如还没建项目目录）就跳过：字面判定已经覆盖
        }
    }
    return isPathInsideAny(realRoots, realTarget);
}

/** 拒绝一条 WS upgrade：回 403 原文并关连接（不进入 WebSocket 握手） */
export function rejectLocalUpgrade(socket: Duplex, reason: string): void {
    const body = JSON.stringify({ error: `禁止访问：${reason}` });
    socket.end(
        'HTTP/1.1 403 Forbidden\r\n' +
            'Connection: close\r\n' +
            'Content-Type: application/json; charset=utf-8\r\n' +
            `Content-Length: ${String(Buffer.byteLength(body))}\r\n` +
            '\r\n' +
            body,
    );
}
