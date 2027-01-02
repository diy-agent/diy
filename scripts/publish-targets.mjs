// scripts/publish-targets.mjs — 「哪些包/应用要发 npm」的**唯一清单**（##522）
//
// 为什么单独成文件：清单原先硬编码在根 sha.sh 的 `_npm_publish_pkgs` 里，而发版工具
// （scripts/release.mjs）也要用它挑 bump 对象 —— 两份必然漂移（加了新包只改一处，
// release 就漏 bump 它，publish 时撞「版本已存在」）。现在两边都从这里取。
//
// 判据：不是「所有 workspace 包」，而是**做过 npm 分发准备**的那些（有 build-artifact /
// dist 发行形态），其余包只 `private: true` 留在仓内。
//
// 2026-12-22（批 26）：某下游 app 脱离本地 diy 软链 + 全局 `diy` 安装 —— 把该 app 与
// app-diy 的 @diy-agent/* 依赖闭包全部补齐发行形态并列入本清单（43 个包）。
export const PUBLISH_TARGETS = [
    'pkgs.ts/agent/agent',
    'pkgs.ts/agent/agent-client',
    'pkgs.ts/agent/agent-protocol',
    'pkgs.ts/agent/agent-runtime',
    'pkgs.ts/agent/agent-store',
    'pkgs.ts/agent/agent-tools-contracts',
    'pkgs.ts/agent/agents-chain',
    'pkgs.ts/agent/attachment',
    'pkgs.ts/agent/chat-tools',
    'pkgs.ts/agent/code-runtime',
    'pkgs.ts/agent/compaction',
    'pkgs.ts/agent/context',
    'pkgs.ts/agent/entity-runtime',
    'pkgs.ts/agent/jobs',
    'pkgs.ts/agent/protocol',
    'pkgs.ts/agent/skills',
    'pkgs.ts/agent/tools',
    'pkgs.ts/agent/work',
    'pkgs.ts/agent/work-tools',
    'pkgs.ts/common/dev-paths',
    'pkgs.ts/core/kb',
    'pkgs.ts/common/log',
    'pkgs.ts/core/migration',
    // OS 平台策略层（app-shell 的窗口落位能力位依赖它；2026-12-27 纳入发布清单）
    'pkgs.ts/common/os',
    'pkgs.ts/common/rpc',
    'pkgs.ts/common/sqlite',
    'pkgs.ts/core/template',
    'pkgs.ts/common/time',
    'pkgs.ts/agent/catalog',
    'pkgs.ts/agent/models-dev-snapshot',
    'pkgs.ts/agent/provider',
    'pkgs.ts/agent/runtime',
    'pkgs.ts/test/llm',
    'pkgs.ts/ui/a2ui',
    'pkgs.ts/ui/agent-ui',
    'pkgs.ts/ui/agent-ui-shadcn',
    'pkgs.ts/ui/chat-core',
    'pkgs.ts/ui/chat-transport-rpc',
    'pkgs.ts/ui/cost-monitor',
    'pkgs.ts/ui/entity-chat',
    'pkgs.ts/ui/shadcn',
    'pkgs.ts/ui/workbench-shell',
    // Electron 薄壳装配层（diy 与私有 consumer app 两个 consumer）
    'pkgs.ts/app/app-shell',
];

// 应用（app）发布目标：产物形态与能力包不同（build/prod + bin/），走 scripts/npm-publish-app.mjs。
// 同样只此一份：release dev 等工具从这里取，别在别处硬编码包名。
export const PUBLISH_APPS = ['apps/diy', 'pkgs.ts/app/diy'];

// `node scripts/publish-targets.mjs` ⇒ 一行一个（给 bash 的 mapfile 用）；`--apps` ⇒ 应用目标
if (process.argv[1] && process.argv[1].endsWith('publish-targets.mjs')) {
    const list = process.argv.includes('--apps') ? PUBLISH_APPS : PUBLISH_TARGETS;
    for (const t of list) console.log(t);
}
