// global.tsx —— 全局层向标题栏注册的按钮：导航开关 / 活动入口 / 设置。**唯一清单**。
//
// 为什么单独成文件（2026-11-28，##43）：这份清单原来是 App.tsx 里一段 inline 的
// `useMemo`，于是它成了「谁重写 App.tsx 谁就丢一颗」的高发区 —— 实际丢过两次：
//   1. 2026-11-25 合 main（27f011c6）：main 的 PR #552 带来 BotsOverlay 那颗，与本分支的
//      `sessions`（"Bot N"）重复，合并时把旧的删了、留了新的；
//   2. 之后 astryx 面删除 + bot-overview 下线，BotsOverlay 那套整体没了 —— 两条互斥路径
//      先后被删，结果标题栏**一颗 Bot 都没有**，而没有任何测试断言「必须有一颗」。
// 教训不是「记得加回去」，而是：标题栏上「必须存在哪些入口」得有个有名字、被测试守着的
// 来源。清单住在这里，`GlobalChrome` 是唯一输入面；改这里要跑 apps/diy2 的单测。
//
// 装什么（用户 2026-11-24 裁，2026-11-28 重申）：活动区两颗**并列，不合并** ——
//   · `bot`  —— 有 Bot 在跑（一轮对话在动）。点击弹出正在运行的房间列表。
//   · `jobs` —— 有后台进程在跑（本实例全部）。点击打开展开式作业面板。
// 两个数字口径不同（房间里的轮次 vs 实例级进程），合并成一个数之后「为什么亮」说不清，
// 点进去也不知道该看哪儿。两颗哪怕都是 0 也常显（否则人分不清「没在跑」和「坏了」）。

import { ActiveErrorsGlyph, ActiveJobsGlyph, RoomStatusChips, navigate } from '@diy-agent/entity-chat';
import { CircleDollarSign, LayoutList, Menu, Settings } from 'lucide-react';

import { SETTINGS_ADDRESS } from './settings';
import { ThemePicker } from './ThemePicker';
import { STATUS_ADDRESS } from './status';
import type { NavAddress } from '@diy-agent/entity-chat';
import { USAGE_ADDRESS } from './usage';
import type { WindowContribution } from '@diy-agent/workbench-shell';

/** 活动区**必须**有的入口（顺序 = 显示顺序）。测试按这份清单钉住，别只改一处。 */
/** 顺序 = 渲染顺序。`errors` 恒占位（glyph 自己决定显不显），所以也在清单里。 */
export const GLOBAL_ACTIVITY_IDS = [
    'room-status',
    'status',
    'usage',
    'errors',
    'jobs',
    'theme',
    'settings',
] as const;

export interface GlobalChrome {
    /** 导航开关：左端那颗（标题栏是整宽的一条，导航自己不再挂收起按钮） */
    nav: { open: boolean; onToggle: () => void };
    /** 设置：同一颗按钮来回切 */
    settings: { on: boolean };
    /** 「所有房间」这一页：进了就高亮（与设置齿轮同一套「代表当前页」的表达） */
    status: { on: boolean };
    /** 「用量花费」页（##49）：与「所有房间」同一套「代表当前页」的表达 */
    usage: { on: boolean };
    /**
     * 进「整页」类页面（设置 / 所有房间 / 用量花费）之前看的那间房。
     *
     * 三颗按钮共用一套「再按一次回到刚才那一页」的逻辑 —— 以前只有设置齿轮有，
     * 另外两颗按下去只能进、回不去，用户得自己找房间（2026-11-30 用户裁）。
     */
    backToRoomId?: string | undefined;
    /** 「回到刚才那间房」的目标地址（实体地址：/task /project /workflow —— room 不对外暴露 URL） */
    backToAddress?: NavAddress | undefined;
    /** 活动区那颗「后台任务」点击后要打开的（作业面板不挂任何页，没房间时也要能开） */
    onOpenJobs: () => void;
}

/** 全局层向标题栏注册的贡献（导航开关 + 活动区） */
export function globalContributions(input: GlobalChrome): WindowContribution[] {
    const { nav, settings, status, usage, backToRoomId, backToAddress, onOpenJobs } = input;

    /**
     * 「整页」按钮的共同行为：没在这一页 → 进去；已经在这一页 → 回到进来之前那间房。
     *
     * 没有房间可回（全新数据根）时停在原地 —— 至少不会把人扔到一个空页面上。
     */
    const togglePage = (target: NavAddress, on: boolean): void => {
        if (!on) {
            navigate(target);
            return;
        }
        if (backToAddress !== undefined) navigate(backToAddress);
    };
    return [
        {
            id: 'nav',
            leading: [
                {
                    id: 'nav',
                    label: nav.open ? '收起导航' : '展开导航',
                    glyph: <Menu className="wb-glyph" />,
                    on: nav.open,
                    onClick: nav.onToggle,
                },
            ],
        },
        {
            id: 'activity',
            activity: [
                {
                    // 四颗「符号 + 数字」，按 **room** 计数（用户 2026-11-29 定形）：
                    //   ? 等你回答 · ! 上一轮出错 · ▶ 在跑 · ● 有未读
                    // 为什么不是"席位 / 投递"：room 有 URL（/room/proj/diy），点开就能导航过去；
                    // 席位级计数同一房间 3 个席位出错会算 3，而且没有名字、点不进去。
                    // 为什么不是一颗 + 角标：四类互相独立，合并之后「为什么亮」说不清。
                    id: 'room-status',
                    label: '房间状态：等你回答 / 上一轮出错 / 在跑 / 有未读（按房间数）',
                    glyph: <RoomStatusChips onOpenAll={() => navigate(STATUS_ADDRESS)} />,
                    standalone: true,
                },
                {
                    // 「所有房间」页的入口：**代表当前页**（进了就高亮，和设置齿轮同一套表达）。
                    // 它和上面四颗不是一回事 —— 四颗是「现在有几件事」的计数（任何页都在），
                    // 这一颗是「我在哪一页」。所以独立成一颗，不做成五颗里的第五个数字。
                    id: 'status',
                    label: status.on ? '返回刚才浏览的页面' : '所有房间：每个房间在等你 / 出错 / 在跑 / 有未读',
                    glyph: <LayoutList className="wb-glyph" />,
                    on: status.on,
                    onClick: () => {
                        togglePage(STATUS_ADDRESS, status.on);
                    },
                },
                {
                    // 「用量花费」页入口（##49）：能寻址（/usage/all）、能刷新回来、能开第二个 ——
                    // 判据与「所有房间」页相同（DESIGN.md §6.5），所以也是独立一页、不塞 Sheet。
                    id: 'usage',
                    label: usage.on ? '返回刚才浏览的页面' : '用量花费：按天 / 模型 / 房间 / bot 看花了多少',
                    glyph: <CircleDollarSign className="wb-glyph" />,
                    on: usage.on,
                    onClick: () => {
                        togglePage(USAGE_ADDRESS, usage.on);
                    },
                },
                {
                    id: 'errors',
                    // 有房间上一轮出错时才出现（没有就不占位置）
                    label: '出错的房间（上一轮失败 / 失联）：点击查看',
                    glyph: <ActiveErrorsGlyph />,
                    // 这颗 glyph 自带 Popover + Button：**不能再套一层壳的 button**
                    // （2026-11-30 实测：漏了它 → console 报 `<button> cannot be a descendant of <button>`）
                    standalone: true,
                },
                {
                    id: 'jobs',
                    // 「后台任务」两个口径（用户 2026-11-24）：这颗 = **本实例全部**（跨房间）；
                    // 房间内输入框底栏那颗 = 本房间。文案必须带上口径，否则两个数字对不上时没人解释得清。
                    label: '后台任务（本实例全部）：有任务在跑时呼吸，点击打开面板',
                    glyph: <ActiveJobsGlyph />,
                    onClick: onOpenJobs,
                },
                {
                    // 主题与明暗（2026-12-02 用户）：**公共按钮**，从对话区工具条移到标题栏最右端 ——
                    // 任何页（含没有对话区的 /workflow/:id）都该能改主题，它不属于聊天。
                    id: 'theme',
                    label: '主题与明暗',
                    glyph: <ThemePicker inBar />,
                    // 自带 DropdownMenu（内部有 button），不能再套一层壳的按钮
                    standalone: true,
                },
                {
                    id: 'settings',
                    // 同一颗按钮来回切：设置页里它显示为按下态，再点一下回对话。
                    label: settings.on ? '返回对话' : '设置',
                    glyph: <Settings className="wb-glyph" />,
                    on: settings.on,
                    onClick: () => {
                        togglePage(SETTINGS_ADDRESS, settings.on);
                    },
                },
            ],
        },
    ];
}
