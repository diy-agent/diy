// info.ts —— `/api/info` 的回包形状（探活判身份 / CLI / 前端监控配置下发共用）。
//
// 原来住在 `server/app.ts`；搬包后 `probe.ts` 要它，若留在 app 会让 runtime → app 成环。

import { APP_ID } from './config';

/** `/api/info` 的回包；`port` 为 null = 还没监听（dev 的 SSR 预装配阶段） */
export interface Diy2AppInfo {
    app: typeof APP_ID;
    pid: number;
    port: number | null;
    home: string;
    env: string;
    /** 入口名（老字段名 variant 仍然保留给读者，值 = launch） */
    variant: string;
    launch: string | null;
    name: string | null;
    tools: 'shell' | 'files';
}
