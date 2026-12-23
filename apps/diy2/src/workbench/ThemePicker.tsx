// ThemePicker.tsx —— 标题栏上的「主题与样式」设置面板：**一套配色 + 明暗 + 状态动效**都在这里调。
//
// 2026-12-22（u9 用户）：从原来的小下拉菜单改成大的配置面板 ——
//   · 明暗（亮 / 暗两档大按钮）
//   · 配色主题（每套带色板预览：background / muted / primary / destructive 四格）
//   · 状态图标「在跑」动效（呼吸 / 扩散 / 旋转，三张预览卡；与标题栏、左侧导航共用一份）
//
// 主题名来自 shadcn 官方 themes.css（12 套：5 灰阶 + 7 彩），已整份收进
// `@diy-agent/ui-shadcn/themes.css`。切换方式就是给 `<html>` 挂 `theme-xxx`（+ `dark`）：
//   · 不挂 `theme-*` 时走 styles.css 的 :root（本仓自己的基准色）；
//   · 挂上之后由 themes.css 的 `.theme-xxx` 覆盖同一批语义变量 —— 组件一行都不用改。
//
// 为什么放这里而不是 entity-chat：主题是**宿主**的事（同一份组件库可以长成任何样子），
// 而且它要改的是 document.documentElement，属于全局副作用。
//
// 持久化走 localStorage：刷新后还在（用户选完不想每次开机再点一遍）。读失败（隐私模式）就退回默认。

import { Check, Moon, Palette, Sun, type LucideIcon } from 'lucide-react';
import * as React from 'react';

import { STATUS_MOTIONS, StatusMotionMark, setStatusMotion, useStatusMotion } from '@diy-agent/entity-chat';
import { Button, Popover, PopoverContent, PopoverTrigger } from '@diy-agent/ui-shadcn';

/** 与 `pkgs.ts/ui/shadcn/src/themes.css` 里的 `.theme-*` 一一对应 */
const THEMES: Array<{ id: string; label: string }> = [
    { id: 'default', label: '默认（本仓基准）' },
    { id: 'neutral', label: 'Neutral' },
    { id: 'zinc', label: 'Zinc' },
    { id: 'slate', label: 'Slate' },
    { id: 'stone', label: 'Stone' },
    { id: 'gray', label: 'Gray' },
    { id: 'red', label: 'Red' },
    { id: 'rose', label: 'Rose' },
    { id: 'orange', label: 'Orange' },
    { id: 'yellow', label: 'Yellow' },
    { id: 'green', label: 'Green' },
    { id: 'blue', label: 'Blue' },
    { id: 'violet', label: 'Violet' },
];

const MODES: ReadonlyArray<readonly ['light' | 'dark', string, LucideIcon]> = [
    ['light', '亮色', Sun],
    ['dark', '暗色', Moon],
];

const KEY = 'diy2.theme';

interface Choice {
    theme: string;
    dark: boolean;
}

function read(): Choice {
    try {
        const raw = localStorage.getItem(KEY);
        if (raw !== null) {
            const parsed = JSON.parse(raw) as Partial<Choice>;
            if (typeof parsed.theme === 'string') {
                return { theme: parsed.theme, dark: parsed.dark === true };
            }
        }
    } catch {
        // 隐私模式 / 坏数据：退回默认，不值得为一条偏好把界面拦住
    }
    return { theme: 'default', dark: false };
}

/**
 * 把选择落到 DOM 上 —— 全仓唯一改主题 class 的地方。
 *
 * **`dark` 挂 `<html>`、`theme-xxx` 挂 `<body>`**，两者不能同元素：
 * themes.css 里暗色那一档写的是后代选择器 `.dark .theme-blue { … }`
 * （官方示例是 `<html class="dark">` 包一层 `.theme-xxx`），
 * 同一个元素上两个 class 不匹配后代选择器 —— 实测挂在同一个 html 上时
 * `class="theme-blue dark"` 但 `--background` 仍是 `hsl(0 0% 100%)`（白）。
 */
function apply(choice: Choice): void {
    document.documentElement.classList.toggle('dark', choice.dark);
    const body = document.body;
    for (const theme of THEMES) {
        if (theme.id !== 'default') body.classList.remove(`theme-${theme.id}`);
    }
    if (choice.theme !== 'default') body.classList.add(`theme-${choice.theme}`);
}

/**
 * 只在最外层跑一次：把主题挂到 DOM 上。
 *
 * 为什么需要它（2026-12-02 用户报「两个页一暗一亮，样式不一致」）：主题原先由
 * 标题栏的 ThemePicker 应用，而**没有标题栏的页**就没人挂 class ——
 * 于是同一台机器上两个 view 一个是暗的一档是亮的。主题是全局事实，它的应用不该
 * 依赖「这页恰好好有一个工具条」。
 */
export function useThemeBootstrap(): void {
    const [choice] = React.useState<Choice>(read);
    React.useEffect(() => {
        apply(choice);
    }, [choice]);
}

/** 色板预览：用各主题自己的 CSS 变量画四格（background / muted / primary / destructive） */
function ThemeSwatch({ id, dark }: { id: string; dark: boolean }) {
    return (
        <span
            aria-hidden
            className={`${dark ? 'dark' : ''} flex size-6 shrink-0 overflow-hidden rounded-md border border-border`}
        >
            <span className={`flex h-full w-full ${id === 'default' ? '' : `theme-${id}`}`}>
                {/* 左半 = 主色（各主题最明显的区别）；右半 = 底 / 失败色 */}
                <span className="h-full w-1/2 bg-primary" />
                <span className="flex h-full w-1/2 flex-col">
                    <span className="flex-1 bg-background" />
                    <span className="flex-1 bg-destructive" />
                </span>
            </span>
        </span>
    );
}

/** 一个可点选的卡片按钮（主题 / 明暗 / 动效共用同一套选中态） */
function OptionButton({
    active,
    onClick,
    title,
    agentId,
    className = '',
    children,
}: {
    active: boolean;
    onClick: () => void;
    title: string;
    agentId: string;
    className?: string;
    children: React.ReactNode;
}) {
    return (
        <button
            type="button"
            data-agent-id={agentId}
            aria-pressed={active}
            title={title}
            onClick={onClick}
            className={`rounded-md border px-2 py-1.5 text-left text-xs transition-colors ${
                active ? 'border-primary bg-primary/10 ring-1 ring-primary/40' : 'border-border hover:bg-accent'
            } ${className}`}
        >
            {children}
        </button>
    );
}

/**
 * 主题与样式按钮。`inBar` = 摆在**顶级标题栏**（用壳自己的 `wb-tb-btn`，与同排按钮同尺寸）；
 * 缺省是对话区工具条里的小按钮（2026-12-02 用户：「这是公共按钮，放标题栏右上角」）。
 */
export function ThemePicker({ inBar = false }: { inBar?: boolean } = {}) {
    const [choice, setChoice] = React.useState<Choice>(read);
    const motion = useStatusMotion();

    // 挂载时应用一次：刷新后 class 不会自己回来
    React.useEffect(() => {
        apply(choice);
        try {
            localStorage.setItem(KEY, JSON.stringify(choice));
        } catch {
            // 存不下就算了，本次会话仍然生效
        }
    }, [choice]);

    return (
        <Popover>
            <PopoverTrigger
                render={
                    inBar ? (
                        <button type="button" className="wb-tb-btn" title="主题与样式" aria-label="主题与样式">
                            <Palette className="size-3.5" />
                        </button>
                    ) : (
                        <Button variant="ghost" size="icon-xs" title="主题与样式" aria-label="主题与样式">
                            <Palette className="size-3.5" />
                        </Button>
                    )
                }
            />
            <PopoverContent align="end" aria-label="主题与样式设置" className="w-96 p-0">
                <div className="flex flex-col gap-3 p-3">
                    {/* 明暗 */}
                    <section>
                        <div className="pb-1.5 text-xs font-medium text-muted-foreground">明暗</div>
                        <div className="grid grid-cols-2 gap-1.5">
                            {MODES.map(([mode, label, Icon]) => (
                                <OptionButton
                                    key={mode}
                                    active={choice.dark === (mode === 'dark')}
                                    agentId={`theme.mode.${mode}`}
                                    title={`切到${label}`}
                                    onClick={() => {
                                        setChoice((prev) => ({ ...prev, dark: mode === 'dark' }));
                                    }}
                                    className="flex items-center gap-2"
                                >
                                    <Icon className="size-3.5 shrink-0" aria-hidden />
                                    <span>{label}</span>
                                </OptionButton>
                            ))}
                        </div>
                    </section>

                    {/* 配色主题（带色板预览） */}
                    <section>
                        <div className="pb-1.5 text-xs font-medium text-muted-foreground">配色主题</div>
                        <div className="grid grid-cols-2 gap-1.5">
                            {THEMES.map((theme) => {
                                const active = theme.id === choice.theme;
                                return (
                                    <OptionButton
                                        key={theme.id}
                                        active={active}
                                        agentId={`theme.option.${theme.id}`}
                                        title={theme.label}
                                        onClick={() => {
                                            setChoice((prev) => ({ ...prev, theme: theme.id }));
                                        }}
                                        className="flex items-center gap-2"
                                    >
                                        <ThemeSwatch id={theme.id} dark={choice.dark} />
                                        <span className="min-w-0 flex-1 truncate">{theme.label}</span>
                                        {active ? (
                                            <Check className="size-3.5 shrink-0 text-primary" aria-hidden />
                                        ) : null}
                                    </OptionButton>
                                );
                            })}
                        </div>
                    </section>

                    {/* 状态图标「在跑」动效 */}
                    <section>
                        <div className="pb-1.5 text-xs font-medium text-muted-foreground">状态图标 · 在跑动效</div>
                        <div className="grid grid-cols-3 gap-1.5">
                            {STATUS_MOTIONS.map(([id, label]) => (
                                <OptionButton
                                    key={id}
                                    active={motion === id}
                                    agentId={`status.motion.${id}`}
                                    title={`在跑动效：${label}`}
                                    onClick={() => {
                                        setStatusMotion(id);
                                    }}
                                    className="flex flex-col items-center gap-1 px-2 py-2 text-center"
                                >
                                    <span className="flex h-8 items-center justify-center text-emerald-500">
                                        <StatusMotionMark motion={id} iconClass="size-4" />
                                    </span>
                                    <span>{label}</span>
                                </OptionButton>
                            ))}
                        </div>
                        <p className="pt-1 text-xs text-muted-foreground">
                            同时作用于标题栏状态图标与左侧导航图标
                        </p>
                    </section>
                </div>
            </PopoverContent>
        </Popover>
    );
}
