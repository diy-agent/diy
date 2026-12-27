// content-update-core.ts —— 「内容更新」的纯逻辑：版本比较 / registry 选择 / npm 元数据解析。
//
// 壳（Electron 主进程）与内容（server + web + cli 产物 = `@diy-agent/app-diy`）分开更新：
//   · 壳本身走 electron-updater（整包，低频）；
//   · 内容从 npm registry 拉新版本 → 解到 `<数据根>/runtime/app-<version>/` → 指针切换 → 重启 server → reload 窗口。
//
// 这里不 import electron / node:fs（单测直跑）；下载与落盘在 content-update.ts，IPC 在 content-updater.ts。

/** 内容包（npm 上的名字；和壳 @diy-agent/diy 是两个包，版本线联动） */
export const CONTENT_PACKAGE = '@diy-agent/app-diy';

/** 缺省 registry：大陆优先 npmmirror，再 npm 官网；并发探测选最快 */
export const DEFAULT_REGISTRIES = ['https://registry.npmmirror.com', 'https://registry.npmjs.org'];

/** 并发探测的超时（到点算失败，换下一个） */
export const REGISTRY_PROBE_TIMEOUT_MS = 3_000;

/** 显式配置覆盖（`DIY_UPDATE_REGISTRY`，逗号分隔）优先于并发探测 */
export function registriesOf(env: Record<string, string | undefined>): string[] {
    const raw = env['DIY_UPDATE_REGISTRY']?.trim();
    if (raw !== undefined && raw !== '') {
        const list = raw
            .split(',')
            .map((item) => item.trim().replace(/\/+$/, ''))
            .filter((item) => item !== '');
        if (list.length > 0) return list;
    }
    return [...DEFAULT_REGISTRIES];
}

/** 版本号里的预发布尾段（`0.1.2-next.3` → `next.3`）；没有则 null */
function prereleaseOf(version: string): string | null {
    const i = version.indexOf('-');
    return i < 0 ? null : version.slice(i + 1);
}

function coreParts(version: string): number[] {
    const core = version.split('-')[0] ?? '';
    const parts = core.split('.').map((part) => Number.parseInt(part, 10));
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

/**
 * 比较两个版本（够用的 SemVer 比较）：a > b 返回正数，相等 0，a < b 负数。
 * 只看 `x.y.z` 与预发布尾段（`-next.1`）；build 元数据（`+…`）忽略。
 */
export function compareVersions(a: string, b: string): number {
    const pa = coreParts(a);
    const pb = coreParts(b);
    for (let i = 0; i < 3; i += 1) {
        const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
        if (diff !== 0) return diff;
    }
    const preA = prereleaseOf(a);
    const preB = prereleaseOf(b);
    if (preA === null && preB === null) return 0;
    if (preA === null) return 1; // 正式版 > 预发布
    if (preB === null) return -1;
    return preA === preB ? 0 : preA > preB ? 1 : -1;
}

/** npm 包元数据 URL（scoped 包的 `/` 要编码成 `%2f`，npmmirror 与 npmjs 都吃这个写法） */
export function metadataUrlOf(registry: string, pkg: string = CONTENT_PACKAGE): string {
    const base = registry.replace(/\/+$/, '');
    return `${base}/${pkg.replace('/', '%2f')}`;
}

/** 内容包允许的 SRI 算法：sha512（npm 现行缺省）/ sha256；sha1 已太弱、不接受 */
export const CONTENT_INTEGRITY_ALGORITHMS = ['sha512', 'sha256'] as const;
export type ContentIntegrityAlgorithm = (typeof CONTENT_INTEGRITY_ALGORITHMS)[number];

export interface ParsedIntegrity {
    algorithm: ContentIntegrityAlgorithm;
    /** base64 摘要（不含 `算法-` 前缀） */
    digest: string;
}

/** 解析 SRI integrity 字符串；缺 / 格式不认识 / 算法不支持（含 sha1）返回 null */
export function parseIntegrity(value: unknown): ParsedIntegrity | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    const dash = trimmed.indexOf('-');
    if (dash <= 0) return null;
    const algorithm = trimmed.slice(0, dash);
    if (!(CONTENT_INTEGRITY_ALGORITHMS as readonly string[]).includes(algorithm)) return null;
    const digest = trimmed.slice(dash + 1);
    // 只接受单一 sha512/sha256 摘要（不接受多值空格分隔）；base64 字符集与填充必须合法
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(digest)) return null;
    return { algorithm: algorithm as ContentIntegrityAlgorithm, digest };
}

export interface ContentDist {
    version: string;
    tarball: string;
    /** SRI 完整性（`sha512-<base64>` / `sha256-<base64>`）；**必填**（缺就拒绝安装） */
    integrity: string;
}

/**
 * 从 registry 的包元数据里取 `dist-tags.latest` 对应的版本信息。
 * 形状不对返回 null；缺 `dist.integrity` 或 integrity 格式/算法不认识则**抛错**
 * （fail closed：交给 `resolveLatestContent` 记为该源失败、换下一个 registry 重试）。
 */
export function distOf(meta: unknown): ContentDist | null {
    if (meta === null || typeof meta !== 'object') return null;
    const record = meta as Record<string, unknown>;
    const tags = record['dist-tags'];
    if (tags === null || typeof tags !== 'object') return null;
    const latest = (tags as Record<string, unknown>)['latest'];
    if (typeof latest !== 'string' || latest.trim() === '') return null;
    const versions = record['versions'];
    if (versions === null || typeof versions !== 'object') return null;
    const entry = (versions as Record<string, unknown>)[latest];
    if (entry === null || typeof entry !== 'object') return null;
    const dist = (entry as Record<string, unknown>)['dist'];
    if (dist === null || typeof dist !== 'object') return null;
    const tarball = (dist as Record<string, unknown>)['tarball'];
    if (typeof tarball !== 'string' || tarball.trim() === '') return null;
    const integrity = (dist as Record<string, unknown>)['integrity'];
    if (typeof integrity !== 'string' || integrity.trim() === '') {
        throw new Error(`元数据缺 integrity（版本 ${latest}），拒绝安装`);
    }
    if (parseIntegrity(integrity) === null) {
        throw new Error(`integrity 格式不认识或算法不支持（版本 ${latest}）：${integrity}`);
    }
    return { version: latest, tarball, integrity };
}

export type ContentFetch = (
    url: string,
    init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * 并发探测 registry 选最快的、并顺手拿它的 latest 版本：
 *   · 每个 registry 同时发请求（带超时），**第一个拿到合法元数据**的赢，其余 abort；
 *   · 全都失败 → 抛错（错误里带各 registry 的失败原因，人看得懂）。
 * 显式配置覆盖（registriesOf）就是列表里只有一个 → 等同于直连它。
 */
export async function resolveLatestContent(opts: {
    registries: string[];
    fetch?: ContentFetch;
    timeoutMs?: number;
}): Promise<{ registry: string; dist: ContentDist }> {
    const fetchFn: ContentFetch = opts.fetch ?? ((url, init) => fetch(url, init));
    const timeoutMs = opts.timeoutMs ?? REGISTRY_PROBE_TIMEOUT_MS;
    const registries = opts.registries.filter((r) => r.trim() !== '');
    if (registries.length === 0) throw new Error('没有可用的更新源（registry 列表为空）');

    return new Promise((resolve, reject) => {
        const controllers = registries.map(() => new AbortController());
        const errors: string[] = [];
        let pending = registries.length;
        let settled = false;

        for (const [index, registry] of registries.entries()) {
            const controller = controllers[index]!;
            const timer = setTimeout(() => {
                controller.abort();
            }, timeoutMs);
            void (async () => {
                try {
                    const res = await fetchFn(metadataUrlOf(registry), { signal: controller.signal });
                    if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
                    const dist = distOf(await res.json());
                    if (dist === null) throw new Error('元数据里没有可用的 latest 版本');
                    clearTimeout(timer);
                    if (settled) return;
                    settled = true;
                    for (const other of controllers) other.abort();
                    resolve({ registry, dist });
                } catch (error) {
                    clearTimeout(timer);
                    errors.push(`${registry}: ${error instanceof Error ? error.message : String(error)}`);
                    pending -= 1;
                    if (!settled && pending === 0) {
                        reject(new Error(`更新源都不可用：${errors.join('；')}`));
                    }
                }
            })();
        }
    });
}
