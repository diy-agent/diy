// nav/index.ts —— 内建来源的注册入口（由 Sidebar 在模块加载时调用一次）。
//
// 单独一层是为了「注册」这件事只发生在一个地方：将来别的包要往侧栏塞东西，走的是
// `registerNavSource`（同一个函数），不需要知道内建三块（置顶 / 项目 / 历史）在哪个文件。
//
// 2026-12-06 删掉第四块「未归属」（`orphans.tsx`）：任务从这一年起**必须有归属**
// （建表 NOT NULL + 写入校验 + 迁移 039 收容存量），没有归属的任务在数据层就造不出来。
// 留一个「兜底分组」等于继续容忍那种状态存在 —— 它自己的注释当时就写着「老数据丢过
// projectId，以后还会有别的类型」，把 bug 讲成了常态。真要再出现，现在会在启动自检里报错。

import { registerNavSource } from '../nav';
import { historySource } from './history';
import { pinnedSource } from './pinned';
import { projectsSource } from './projects';

let registered = false;

/** 幂等：热更新会重复执行模块，重复注册同一个 id 只是覆盖（`registerNavSource` 的语义） */
export function registerBuiltinNav(): void {
    if (registered) return;
    registered = true;
    // order 决定上下：置顶（5）→ 项目树（10）→ 历史（20）
    registerNavSource(pinnedSource);
    registerNavSource(projectsSource);
    registerNavSource(historySource);
}
