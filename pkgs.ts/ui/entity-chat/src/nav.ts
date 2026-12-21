// nav.ts —— 侧栏导航块的契约类型（内建四块共享，见 `nav/` 目录）。
//
// 2026-12-21：公开的 `registerNavSource` 插槽（注册表 / 订阅 / 排序）已删 —— 全仓只有内建
// 四块，没有外部贡献者；`nav/index.ts` 现在是一个按顺序排好的常量数组 `NAV_SOURCES`。
//
// 每一项只做一件事：`render(context)` 返回一段节点。壳不假设它画的是什么，也不给它
// 开洞 —— 要用地址就用 `context.address`，要知道展开态就用 `context.open`。

import * as React from 'react';

import type { NavAddress } from './address';
import type { Chat } from './model';

/** 来源拿到的只读上下文：壳的状态 + 壳提供的容器动作 */
export interface NavContext {
    /** 侧栏是否展开。收起态（rail，56px）只能放图标，来源自己降级 */
    open: boolean;
    /** 当前的地址 —— 判断「选中」必须用它，`selectedId` 只是 chat 页上的投影 */
    address: NavAddress;
    /** 壳提供的容器动作（新建项目 / 新建任务 / 请求删除，对话框归 App 所有） */
    host: NavHost;
}

export interface NavHost {
    onCreateProject(): void;
    onCreateTask(projectId: string): void;
    onRequestDelete(chat: Chat): void;
    /** 收起态里某些入口需要「先展开侧栏」才能继续 */
    onExpandSidebar(): void;
}

export interface NavSource {
    /** 稳定 id（React key / 调试用） */
    id: string;
    render(context: NavContext): React.ReactNode;
}
