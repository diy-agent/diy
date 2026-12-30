// settings.ts —— 「设置」这一页的身份与地址。
//
// 为什么单独一个文件，而不留在 App.tsx 里：这三个字是对外的**约定**，四个地方指它 ——
// 地址栏（`/settings/model`）、标题栏齿轮、「模型配置不全」横幅上的「去配置」、
// 以及机器人配置页。放在壳里就等于把约定埋进实现；分出来之后，单测也能只引这一份，
// 不必把整个 React 壳拖进来。
//
// ⚠ 导入即生效（`registerPage` 是模块级副作用）：谁引这份常量，谁就顺带把这一页注册给
// entity-chat 的地址体系了。反过来，**忘了引**的后果是 `navigate('/settings/…')` 被判成
// 坏地址、静默落到第一个房间 —— 所以别把这行挪进函数里。

import { addressOf, registerPage } from '@diy-agent/entity-chat';

/** 页类型。地址第一段就是它：`/settings/<段>` */
export const SETTINGS_PAGE = 'settings';

/**
 * 设置页的两段。第二段就是地址里的 `id`（`parseAddress` 只认 `page + id` 两段）。
 *
 * 为什么是地址而不是壳里的 `screen` 状态：每一段都能刷新 / 后退 / 贴链接（2026-11-24 用户报的
 * 「设置页点别的页切换不了」就是壳状态的病根）。多一段主题就多一个常量，不需要动壳。
 */
export const SETTINGS_SECTIONS = {
    model: { id: 'model', label: '模型', address: addressOf(SETTINGS_PAGE, 'model') },
    /**
     * 故障注入（2026-12-21 用户：prod 也可用，不再按构建 / 环境门控）。
     *
     * 为什么放进设置页而不是另开一个 dev 面板：验重试必须「造故障 → 回房间发一句话 → 看结果」，
     * 三段在同一个窗口里才谈得上快。另开一个入口等于换个地方继续开两个 app（用户 2026-12-06）。
     */
    dev: { id: 'dev', label: '故障注入', address: addressOf(SETTINGS_PAGE, 'dev') },
    /**
     * 压缩（2026-12-10 用户：「压缩单独放到一个配置页里，不要和模型放一起」）。
     *
     * 从模型页里搬出来的原因：模型页回答「用哪个模型 / 谁家的账号」，压缩回答
     * 「什么时候把历史折叠掉」—— 两件事的读者和改法都不一样，挤在一块会互相淹没。
     */
    compact: { id: 'compact', label: '压缩', address: addressOf(SETTINGS_PAGE, 'compact') },
    // 2026-12-25 用户裁：Loop 停用 —— 「Loop 模式」设置入口先注释掉（恢复时解回）
    // loop: { id: 'loop', label: 'Loop 模式', address: addressOf(SETTINGS_PAGE, 'loop') },
    /**
     * 审批（2026-12-30 Work #276）：全局默认审批挡 + 每个 project bot 的开关（跟随全局 / 自动挡 / 人接管）。
     * 全局值仍落 `<home>/flow/settings.json` 的 approvalMode（沿用既有总配置，不另开一份真源）。
     */
    approval: { id: 'approval', label: '审批', address: addressOf(SETTINGS_PAGE, 'approval') },
    /**
     * 工作流与规范（批 24 v3）：共享工作流定义 + 工作规范 + 项目分配 + 全局审批挡。
     * 落盘 `<home>/flow/`；改模板后已开批跟随最新。
     */
    flow: { id: 'flow', label: '工作流与规范', address: addressOf(SETTINGS_PAGE, 'flow') },
    /**
     * 维护任务（#136）：执行内容清理 / 调试产物清理 / 正文仓滚动淘汰这类后台维护活。
     *
     * 放设置页：它们是实例自己的周期行为（开关 / 周期 / 手动起停 / 运行记录），
     * 不进对话也不属于哪个房间。
     */
    maintenance: { id: 'maintenance', label: '维护任务', address: addressOf(SETTINGS_PAGE, 'maintenance') },
    /**
     * 更新（2026-12-27）：壳（electron-updater 整包）与内容（npm 内容包）两层分开展示与触发。
     * 入口在 preload 的 contextBridge（`window.diyUpdater` / `window.diyContentUpdater`）；
     * 浏览器直开没有这两个对象，页面会说明。
     */
    update: { id: 'update', label: '更新', address: addressOf(SETTINGS_PAGE, 'update') },
} as const;

export type SettingsSection = keyof typeof SETTINGS_SECTIONS;

/** 缺省段（齿轮 / 横幅「去配置」都落在这里） */
export const SETTINGS_ADDRESS = SETTINGS_SECTIONS.model.address;

/**
 * 地址的 `id` → 段。不认识的段（手改的地址、旧链接）落到缺省段，不报错也不落白屏。
 */
/**
 * tab 栏上真正要显示的段。
 *
 * 2026-12-21 用户：混沌测试 prod 也可用 —— `dev` 段不再按构建门控（`diy.dev.*` 生产实例也绑了，
 * 见 `server/app.ts` 的 createDiyApp 缺省装配注入器）。
 */
export function visibleSettingsSections(): SettingsSection[] {
    return Object.keys(SETTINGS_SECTIONS) as SettingsSection[];
}

export function sectionOf(id: string): SettingsSection {
    /*
     * 机器人段已经整段删掉（2026-12-09，`bot_profiles` 下线）—— 老链接 `/settings/bots/task`
     * 落到缺省的「模型」段，不报错也不白屏。
     */
    return id in SETTINGS_SECTIONS ? (id as SettingsSection) : 'model';
}

registerPage(SETTINGS_PAGE);
