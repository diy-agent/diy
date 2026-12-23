// @diy-agent/diy2-runtime —— diy2 运行底座：配置裁决 / 实例注册表与探活 / HTTP+RPC 服务面 / 日志与外送（otlp·redact·guard）/ 内容保留策略
//
// 桶文件（Node 侧包，barrel 可用；浏览器侧不消费本包）。

export * from './config';
export * from './log';
export * from './otlp';
export * from './redact';
export * from './export-guard';
export * from './system-chunks';
export * from './version';
export * from './runtime-env';
export * from './open-dir';
export * from './cwd';
export * from './git-repo';
export * from './repo-files';
export * from './static';
export * from './rpc';
export * from './page-bridge';
export * from './page-tools';
export * from './tool-output-read';
export * from './bot-identities';
export * from './agent-bridge';
export * from './agent-hosted';
export * from './loop-modes';
export * from './flows';
export * from './next-request';
export * from './registry';
export * from './listen';
export * from './probe';
export * from './services';
export * from './monitor-config';
export * from './retention';
export * from './content-policy';
export * from './options';
export * from './info';
export * from './home-migrate';

// 两处同名导出（历史重复定义）：显式挑一个，消掉 TS2308 歧义
export { expandHome } from './cwd';
export { isPidAlive } from './registry';
