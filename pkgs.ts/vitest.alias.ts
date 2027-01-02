// pkgs.ts/vitest.alias.ts — 测试期把 workspace 能力包解析回 **src**（##453 方案 B）
//
// 为什么需要：各包的 package.json 的 main/exports 已指 `lib/*.js`（Electron 在
// `Resources/runtime/node_modules/` 里用 **Node 直接 import**，Node 加载不了 `.ts`）。
// 但单测要跑的是**源码**：改了 src 立刻生效、不必先 build，报错栈也落在源码上。
// 判据：只影响 vitest（`vite` 构建 / Electron 运行仍读 lib）—— 运行形态与开发期各取所需。
//
// 用法（每个会 import 能力包的 vitest 配置里）：
//   import { workspaceAliases } from "../vitest.alias";
//   resolve: { alias: [...workspaceAliases] }
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKGS = resolve(fileURLToPath(new URL('.', import.meta.url)));
const REPO = resolve(PKGS, '..');

/**
 * 包名 → 目录与**类型入口**（新增能力包 = 这里加一行）。
 * 路径相对仓根：`pkgs.ts/*` 的源码在 `src/`；`apps/*` 是 profile（摊在目录根，##458）。
 */
const LOCATIONS: Record<string, { dir: string; entry: string }> = {
    '@diy-agent/time': { dir: 'pkgs.ts/common/time', entry: 'src/index.ts' },
    // Work #338：公共巡检引擎（common 包群，业务无关）
    '@diy-agent/watch': { dir: 'pkgs.ts/common/watch', entry: 'src/index.ts' },
    '@diy-agent/agent-watch': { dir: 'pkgs.ts/agent/agent-watch', entry: 'src/index.ts' },
    '@diy-agent/attention': { dir: 'pkgs.ts/agent/attention', entry: 'src/index.ts' },
    '@diy-agent/activity-feed': { dir: 'pkgs.ts/common/activity-feed', entry: 'src/index.ts' },
    '@diy-agent/sqlite': { dir: 'pkgs.ts/common/sqlite', entry: 'src/index.ts' },
    '@diy-agent/log': { dir: 'pkgs.ts/common/log', entry: 'src/index.ts' },
    '@diy-agent/compaction': { dir: 'pkgs.ts/agent/compaction', entry: 'src/index.ts' },
    '@diy-agent/tools': { dir: 'pkgs.ts/agent/tools', entry: 'src/index.ts' },
    '@diy-agent/jobs': { dir: 'pkgs.ts/agent/jobs', entry: 'src/index.ts' },
    '@diy-agent/context': { dir: 'pkgs.ts/agent/context', entry: 'src/index.ts' },
    '@diy-agent/facts': { dir: 'pkgs.ts/core/facts', entry: 'src/index.ts' },
    '@diy-agent/llm-provider': { dir: 'pkgs.ts/agent/provider', entry: 'src/index.ts' },
    '@diy-agent/template': { dir: 'pkgs.ts/core/template', entry: 'src/index.ts' },
    '@diy-agent/rpc': { dir: 'pkgs.ts/common/rpc', entry: 'src/index.ts' },
    '@diy-agent/app-shell': { dir: 'pkgs.ts/app/app-shell', entry: 'src/index.ts' },
    '@diy-agent/workbench-shell': { dir: 'pkgs.ts/ui/workbench-shell', entry: 'src/index.ts' },
    '@diy-agent/migration': { dir: 'pkgs.ts/core/migration', entry: 'src/index.ts' },
    '@diy-agent/model-catalog': { dir: 'pkgs.ts/agent/catalog', entry: 'src/index.ts' },
    '@diy-agent/model-runtime': { dir: 'pkgs.ts/agent/runtime', entry: 'src/index.ts' },
    // 补齐：这些包以前不在单测导入链上，RPC 切换后链路经 agent/protocol 走到它们；不在表里就只能按
    // package.json 的 exports 解析到 lib/*.js（未构建）→ 加载期 `Failed to resolve entry`。
    '@diy-agent/os': { dir: 'pkgs.ts/common/os', entry: 'src/index.ts' },
    '@diy-agent/kb': { dir: 'pkgs.ts/core/kb', entry: 'src/index.ts' },
    '@diy-agent/dev-paths': { dir: 'pkgs.ts/common/dev-paths', entry: 'src/index.ts' },
    '@diy-agent/protocol': { dir: 'pkgs.ts/agent/protocol', entry: 'src/index.ts' },
    '@diy-agent/agent-protocol': { dir: 'pkgs.ts/agent/agent-protocol', entry: 'src/index.ts' },
    '@diy-agent/agent-store': { dir: 'pkgs.ts/agent/agent-store', entry: 'src/index.ts' },
    '@diy-agent/agent-runtime': { dir: 'pkgs.ts/agent/agent-runtime', entry: 'src/index.ts' },
    '@diy-agent/agui-compat': { dir: 'pkgs.ts/agent/agui-compat', entry: 'src/index.ts' },
    '@diy-agent/agent-client': { dir: 'pkgs.ts/agent/agent-client', entry: 'src/index.ts' },
    '@diy-agent/attachment': { dir: 'pkgs.ts/agent/attachment', entry: 'src/index.ts' },
    '@diy-agent/agent': { dir: 'pkgs.ts/agent/agent', entry: 'src/index.ts' },
    '@diy-agent/entity-runtime': { dir: 'pkgs.ts/agent/entity-runtime', entry: 'src/index.ts' },
    '@diy-agent/agents-chain': { dir: 'pkgs.ts/agent/agents-chain', entry: 'src/index.ts' },
    '@diy-agent/skills': { dir: 'pkgs.ts/agent/skills', entry: 'src/index.ts' },
    '@diy-agent/code-runtime': { dir: 'pkgs.ts/agent/code-runtime', entry: 'src/index.ts' },
    '@diy-agent/work': { dir: 'pkgs.ts/agent/work', entry: 'src/index.ts' },
    '@diy-agent/test-llm': { dir: 'pkgs.ts/test/llm', entry: 'src/index.ts' },
    '@diy-agent/chat-core': { dir: 'pkgs.ts/ui/chat-core', entry: 'src/index.ts' },
    '@diy-agent/agent-ui': { dir: 'pkgs.ts/ui/agent-ui', entry: 'src/index.ts' },
    '@diy-agent/agent-ui-shadcn': { dir: 'pkgs.ts/ui/agent-ui-shadcn', entry: 'src/index.ts' },
    '@diy-agent/chat-transport-rpc': { dir: 'pkgs.ts/ui/chat-transport-rpc', entry: 'src/index.ts' },
    '@diy-agent/entity-chat': { dir: 'pkgs.ts/ui/entity-chat', entry: 'src/index.ts' },
    '@diy-agent/cost-monitor': { dir: 'pkgs.ts/ui/cost-monitor', entry: 'src/index.ts' },
    '@diy-agent/a2ui': { dir: 'pkgs.ts/ui/a2ui', entry: 'src/index.ts' },
    // 2026-12-22：#1208 把 exports 默认入口改成 dist/*.js 后，这五个包不在表里 → 单测加载期
    // `Failed to resolve entry`（main 上也一样）。补上，按本文件头注的规矩「新增能力包 = 这里加一行」。
    '@diy-agent/agent-tools-contracts': { dir: 'pkgs.ts/agent/agent-tools-contracts', entry: 'src/index.ts' },
    '@diy-agent/subagent-contracts': { dir: 'pkgs.ts/agent/subagent-contracts', entry: 'src/index.ts' },
    '@diy-agent/subagent': { dir: 'pkgs.ts/agent/subagent', entry: 'src/index.ts' },
    '@diy-agent/flow-loop': { dir: 'pkgs.ts/agent/flow-loop', entry: 'src/index.ts' },
    '@diy-agent/chat-tools': { dir: 'pkgs.ts/agent/chat-tools', entry: 'src/index.ts' },
    '@diy-agent/work-tools': { dir: 'pkgs.ts/agent/work-tools', entry: 'src/index.ts' },
    '@diy-agent/models-dev-snapshot': { dir: 'pkgs.ts/agent/models-dev-snapshot', entry: 'src/index.ts' },
    '@diy-agent/ui-shadcn': { dir: 'pkgs.ts/ui/shadcn', entry: 'src/index.ts' },
    // 2026-12-22 拆包：diy 服务端 / CLI（apps/diy 瘦成装配壳）
    '@diy-agent/diy-runtime': { dir: 'pkgs.ts/app/diy-runtime', entry: 'src/index.ts' },
    '@diy-agent/diy-storage': { dir: 'pkgs.ts/app/diy-storage', entry: 'src/index.ts' },
    '@diy-agent/diy-maintenance': { dir: 'pkgs.ts/app/diy-maintenance', entry: 'src/index.ts' },
    '@diy-agent/diy-observability': { dir: 'pkgs.ts/app/diy-observability', entry: 'src/index.ts' },
    '@diy-agent/diy-cli': { dir: 'pkgs.ts/app/diy-cli', entry: 'src/index.ts' },
    '@diy-agent/diy': { dir: 'pkgs.ts/app/diy', entry: 'src/index.ts' },
};

/**
 * 子路径**不镜像** `src/` 目录的包：显式给出真源（值 = 仓内相对路径）。
 *
 * 为什么需要：下面的通用子路径规则是 `<包>/<其后>` → `src/<其后>`，它默认包内布局与包名子路径同构
 * （`@diy-agent/facts/node` → `src/node/index.ts` 成立）。rpc 的传输层不成立 ——
 * `@diy-agent/rpc/http` 的真源在 `src/transport/http/index.ts`，通用规则会指向不存在的 `src/http`
 * （vite 报 `Cannot find package '@diy-agent/rpc/http'`）。新增这类包 = 这里加一行。
 */
const SUBPATH_SOURCES: Record<string, string> = {
    // 纯类型入口：给 `types: []` 的包（protocol）留一条不碰 node 的路径
    '@diy-agent/attachment/types': 'pkgs.ts/agent/attachment/src/types.ts',
    '@diy-agent/rpc/http': 'pkgs.ts/common/rpc/src/transport/http/index.ts',
    '@diy-agent/rpc/ws': 'pkgs.ts/common/rpc/src/transport/ws/index.ts',
    '@diy-agent/rpc/cli': 'pkgs.ts/common/rpc/src/cli/index.ts',
};

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 子路径别名优先取 package.json 的 `exports["types"]`：
 * 各包导出布局并不统一（`@diy-agent/rpc/http` 在 `src/transport/http/index.ts`，
 * `@diy-agent/compaction/compaction` 在 `src/compaction.ts`），按目录硬套 `src/<sub>` 会漏。
 */
function exportAliases(name: string, dir: string): Array<{ find: RegExp; replacement: string }> {
    const abs = resolve(REPO, dir);
    let exports: Record<string, unknown> = {};
    try {
        exports =
            (JSON.parse(readFileSync(resolve(abs, 'package.json'), 'utf8')) as { exports?: Record<string, unknown> })
                .exports ?? {};
    } catch {
        return [];
    }
    const out: Array<{ find: RegExp; replacement: string }> = [];
    for (const [key, value] of Object.entries(exports)) {
        if (key === '.') continue;
        const target = typeof value === 'string' ? value : (value as { types?: unknown } | null)?.types;
        if (typeof target !== 'string' || !target.endsWith('.ts')) continue;
        const rel = target.replace(/^\.\//, '');
        if (key.includes('*')) {
            // `./*` → `./src/*.ts`：把 `*` 换成正则捕获 `$1`
            out.push({ find: new RegExp(`^${esc(name)}/(.*)$`), replacement: resolve(abs, rel).replace(/\*/g, '$1') });
        } else {
            out.push({
                find: new RegExp(`^${esc(name)}/${esc(key.replace(/^\.\//, ''))}$`),
                replacement: resolve(abs, rel),
            });
        }
    }
    return out;
}

/**
 * 裸包名与子路径都指回源码（子路径 `$1` 不带扩展名，由 vite 按 extensions 补 .ts）。
 *
 * 优先级（高 → 低）——合并时的两边**都要**（各自解决真问题）：
 *   ① `SUBPATH_SOURCES` 精确匹配：子路径不镜像 `src/` 的包（如 `@diy-agent/remote/node`）；
 *   ② 裸包名 → 包入口；
 *   ③ `exports["types"]` 驱动的精确子路径（见 `exportAliases`，解决非镜像布局）；
 *   ④ 兜底：`<包>/<其后>` → 入口同级目录下的 `<其后>`。
 */
export const workspaceAliases = [
    ...Object.entries(SUBPATH_SOURCES).map(([name, file]) => ({
        find: new RegExp(`^${esc(name)}$`),
        replacement: resolve(REPO, file),
    })),
    ...Object.entries(LOCATIONS).flatMap(([name, { dir, entry }]) => {
        const abs = resolve(REPO, dir);
        return [
            { find: new RegExp(`^${esc(name)}$`), replacement: resolve(abs, entry) },
            ...exportAliases(name, dir),
            { find: new RegExp(`^${esc(name)}/(.*)$`), replacement: `${resolve(abs, dirname(entry))}/$1` },
        ];
    }),
];
