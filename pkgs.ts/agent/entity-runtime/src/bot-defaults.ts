// bot-defaults.ts —— 新建 bot 时的「出厂值」（2026-12-09）。
//
// ## 为什么需要它
//
// `bot_profiles`（出生模板）删掉了。它原先同时干两件事：
//   · 一类房间共用的**出厂值**（颜色 / 人格 / 模型）
//   · 一个可以改名、改人格的**配置对象**
//
// 第一件事不能凭空消失 —— 新任务建出来总得有个颜色和一句人格，否则每个 bot 都要人先配一遍。
// 所以它下沉成**代码里的常量**：建 bot 那一刻写进 `bots` 行，之后就是个普通字段
// （想单独调某个 bot 就直接改那一行，不再有「模板改了全体跟变」这种继承）。
//
// 第二件事按用户 2026-12-09 的裁定取消了：color / instructions **不再可配**
// （设置页「机器人」整段删）。彻底从 Bot 上去掉是下一步，这次先保行为不变。

export interface BotTraits {
    readonly color: string;
    readonly instructions: string;
    /** 连依附对象都认不出来时的显示名（老数据兜底） */
    readonly label: string;
}

const DEFAULT_COLOR = '#a1a1aa';

/**
 * 各领域类型的出厂值。
 *
 * 词表与 `Chat.type` 一致（project / task / global 为主，
 * 插件类型自己定 —— 认不出的一律走兜底，不报错）。
 */
const TRAITS: Readonly<Record<string, BotTraits>> = {
    project: {
        color: '#7cc4ff',
        instructions: '工程视角：先结论后理由，改动要给影响面与回滚。',
        label: '项目助手',
    },
    task: {
        color: '#a3e635',
        instructions: '任务视角：动手前先查证，改完自己验一遍再说结论。',
        label: '任务助手',
    },
    global: { color: DEFAULT_COLOR, instructions: '', label: '助手' },
    // worker（批 11 / u42）：租约里的执行者 —— 只做被指派的那条 WorkItem，不建 task 账本
    worker: {
        color: '#fbbf24',
        instructions: 'worker 视角：只做租约里的那条 WorkItem；交付写 deliverable / receipt（带 fencing token）。',
        label: 'worker',
    },
    // 内置「页面助手」房间（主 app 的全局悬浮助手，批 12）：能读 / 指路 / 操作当前页面
    assistant: {
        color: '#c084fc',
        instructions: '页面助手：先读当前页面再说话，能高亮指路、按编号操作页面。',
        label: '页面助手',
    },
};

export function defaultBotTraitsOf(domainType: string): BotTraits {
    return TRAITS[domainType] ?? { color: DEFAULT_COLOR, instructions: '', label: '助手' };
}
