// ScopeBadge —— 条目的可见性图标（2026-11-30）。
//
// 为什么要它：以前「这条模型看不看得见」是**隐含**的（notice 一律不进上下文、error 一律
// 只给人看），只有读代码才知道。于是出现两种错都看不见：一条本该告诉模型的事实配成了
// 「只有人」，或者一句本该私密的话配成了「全房可见」。
//
// 现在每条事件自己带 `scope`（四阶）+ `target.recipients`（定向名单），界面上就画成一颗图标，
// 悬停能看到它到底是什么意思、收到了谁 —— 平时扫一眼就能发现配错的。
//
// 图标只用字符 + 语义色，不引新依赖；悬停用原生 title（名单通常一两个人，不值得为它开卡片）。

import type { EventScope } from '@diy-agent/protocol';

/** 四阶：阶梯（trace → self → public）+ 一条旁支（ui） */
const META: Record<EventScope, { glyph: string; label: string; hint: string }> = {
    trace: { glyph: '◌', label: '只留档', hint: '不进对话、也不进任何模型，只在会话日志里' },
    self: { glyph: '◑', label: '只有它自己', hint: '只有名单上的人读得到，别人不知道' },
    public: { glyph: '●', label: '全员可见', hint: '这个会话的 bot 下一轮读得到' },
    ui: { glyph: '○', label: '只有人', hint: '界面上看得见，任何模型都读不到' },
};

export function ScopeBadge({
    visibility,
}: {
    visibility: { scope: EventScope; recipients: readonly string[] };
}) {
    const meta = META[visibility.scope];
    const who = visibility.recipients.length === 0 ? '没有定向接收人' : `收到：${visibility.recipients.join('、')}`;
    return (
        <span
            className="text-muted-foreground/60 cursor-default select-none"
            title={`${meta.label} —— ${meta.hint}\n${who}`}
            aria-label={meta.label}
            data-scope={visibility.scope}
        >
            {meta.glyph}
        </span>
    );
}
