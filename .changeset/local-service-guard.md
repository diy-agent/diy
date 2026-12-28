---
'@diy-agent/diy-runtime': patch
'@diy-agent/app-diy': patch
---

**本机服务访问校验（批 13 / u48）**：diy 本机 HTTP / WS 服务（生产入口、dev 入口、`/rpc` upgrade、迁移态）统一加 Host / Origin 白名单（只接受 `127.0.0.1` / `localhost` / `[::1]` 且端口等于本连接实际监听端口；有 Origin 时必须同源，无 Origin 放行；不加 token），拒绝回 403；所有响应加 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer` 与 CSP（`frame-ancestors 'none'` / `base-uri 'none'` / `object-src 'none'` 等）；`/api/open-directory` 收紧为只允许数据根、项目 / 任务目录（含 `~/` 展开）、应用 / 仓库目录与技能目录内的路径，越界回 403。
