// surfaces/registry.tsx —— 表面注册表：shell 只认这个数组，不写 if (tab === …)。
//
// 两面并存不是「选不出来」，而是刻意保留的 A/B：Astryx 面用设计系统的 Chat 组件，
// shadcn 面全裸 Tailwind —— 同一份时间线、同一套 chat-core，两种画法。
// 2026-11-23 已把两面能力对齐（共用 shared.ts 的映射与业务件，缺的复制 / @ 补全 /
// 回到底部 / 空态都补齐），第三面 assistant-ui 已删（它 2491 行 registry 件里大半能力
// 没有对应事实可接，见 ~/.diy2/docs-archive/plans/2026-11-24-surface-parity.md）。
//
// 2026-11-25 裁决（见 surface-parity 文档 §7）：**Astryx 面冻结为参考实现** ——
// 不再追新功能、不进「每次 UI 改动双面验证」的门，只保编译通过与一条冒烟；
// 缺省面改为 shadcn。翻回 Astryx 只为两件事：核对某个交互该长什么样，
// 或者 canary 依赖炸了要临时换回。2~4 周真实使用后复查是否删除。
//
// 2026-11-26 裁决（用户）：**Astryx 面标记为废弃（deprecated）**。区别在于措辞与
// 后续动作：「冻结」是「先别动它」，「废弃」是「不要再往上加东西，且随时可删」。
// 具体落到三件事：① 注册表的 hint 与 UI 上的 tab 标明废弃；② 新代码不 import 这一面；
// ③ 删除的前置条件只剩一条 —— 见 `~/.diy2/docs-archive/plans/2026-11-24-surface-parity.md` §7 末尾。
//
// 缺省是哪一面由壳层决定（现在取 'shadcn'），这里不排序含义。
//
// 2026-11-26：Astryx 面**已删除**（本文件只剩 shadcn 一条）。数组与 `ChatSurface` 形状
// 刻意保留 —— 壳层（tab、visited 缓存、surface.ts 的 store）都按「可能是多面」写的，
// 少一条不需要改它们；将来真要加第三面，只需在这里多一条。
//
// 2026-12-15：第三面由**外部包**注册（`registerSurfaceVariant`）—— 宿主不再认识具体实现。
// 比如「富组件」表面是 `@diy-agent/a2ui` 提供的（组合根 apps/diy2 包一层 provider 注册进来）。

import type { FC, ReactNode } from 'react';

import type { ConversationView } from '../view';
import { ShadcnSurface } from './shadcn/Surface';

export interface ChatSurfaceProps {
    targetId: string;
    composerExtras?: ReactNode;
    view?: ConversationView;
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

/**
 * 一个表面变体怎么包住默认面：Base = 默认的 shadcn 表面组件；
 * 变体只做外层包装（比如塞一个风格 context），不重写聊天本身。
 */
export type SurfaceWrap = (Base: FC<ChatSurfaceProps>, props: ChatSurfaceProps) => ReactNode;

export const SURFACES: ChatSurface[] = [
    {
        id: 'shadcn',
        name: 'shadcn',
        hint: '原生 Tailwind + chat-core，无 chat 库',
        Component: ShadcnSurface,
    },
];

/**
 * 追加一个表面变体（组合根在渲染前调用；重复 id 忽略）。
 *
 * 例：`registerSurfaceVariant({ id: 'rich', name: '富组件', hint: '…',
 *   wrap: (Base, props) => <A2uiStyleProvider value="rich"><Base {...props} /></A2uiStyleProvider> })`
 */
export function registerSurfaceVariant(spec: {
    id: string;
    name: string;
    hint: string;
    wrap: SurfaceWrap;
}): void {
    if (SURFACES.some((surface) => surface.id === spec.id)) return;
    const Base = ShadcnSurface;
    const Component: FC<ChatSurfaceProps> = (props) => <>{spec.wrap(Base, props)}</>;
    SURFACES.push({ id: spec.id, name: spec.name, hint: spec.hint, Component });
}
