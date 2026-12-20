// surfaces/registry.tsx —— 表面注册表：shell 只认这个数组，不写 if (tab === …)。
//
// 历史：Astryx 面 2026-11-26 删除；2026-12-15 曾由外部包注册第二个表面变体（registerSurfaceVariant
// 注册的「rich / 富组件」tab），2026-12-17 用户裁定删掉 —— 它不是另一套对话表面，只是给 A2UI 块
// 换渲染器风格的对比实验开关（现在默认表面里含 Basic Catalog 之外组件/图表的消息自动走富组件渲染器）。
//
// 现在只有 shadcn 一面；数组与 `ChatSurface` 形状保留 —— 壳层（tab、visited 缓存、surface.ts 的
// store）仍按「可能是多面」写，将来真要加一面只需在这里多一条。缺省面由壳层决定（'shadcn'）。

import type { FC, ReactNode } from 'react';

import type { ConversationView } from '../view';
import { ShadcnSurface } from './shadcn/Surface';

export interface ChatSurfaceProps {
    targetId: string;
    composerExtras?: ReactNode;
    view?: ConversationView;
    /** 打开宿主的「设置 → 模型」页（错卡的「模型设置」链接用） */
    onOpenModelSettings?: () => void;
}

export interface ChatSurface {
    id: string;
    name: string;
    hint: string;
    /**
     * `composerExtras` = 输入框底栏那一行（上下文 / 模型 / 作业）。
     *
     * 它由**壳层**渲染（`ComposerBar`：模型弹窗、上下文压缩都在壳里），surface 只把它摆进
     * 自己 composer 的底栏 —— 两面各长一份就必然漂移，而这三个 chip 与「哪个 surface」无关。
     */
    Component: FC<ChatSurfaceProps>;
}

export const SURFACES: ChatSurface[] = [
    {
        id: 'shadcn',
        name: 'shadcn',
        hint: '原生 Tailwind + chat-core，无 chat 库',
        Component: ShadcnSurface,
    },
];
