// services.ts —— 受管服务的**装配层**（##71）。
//
// 实现整份搬去了 `@diy-agent/service`（`pkgs.ts/core/service`）：登记 / 状态现算 / 启停 /
// 自愈 / 日志尾巴 / 开机拉起都是**能力**，不该住在 app 里（用户 2026-12-12：「不要啥都放到
// app 里，拆开放到 pkg，app 现在太大了」）。
//
// 这个文件只剩一件事：**把 diy2 的日志句柄交给它**（能力包不 import 应用，见包里的
// `ServiceLogger`）。**别在这里加实现** —— 要加就加进包，再 re-export 出来。

import { setServiceLogger } from '@diy-agent/service';

import { openLog } from './log';

setServiceLogger(openLog('services'));

export * from '@diy-agent/service';
