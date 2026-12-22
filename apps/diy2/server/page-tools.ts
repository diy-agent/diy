// page-tools.ts —— 页面工具共享工厂（批 12 / u23）：read_page / guide_page / act_page。
//
// 两个宿主共用这一份（之前迁移页在 migrate-mode.ts 里内联了一份；主 app 的全局助手再抄一份就两份走散）：
//   · 迁移态（迁移屏的临时助手）—— createPageTools(pageBridge)
//   · 主 app 的「页面助手」会话 —— 也只有这个会话注入（普通任务房间不给）
//
// 页面协议走 `PageA11yBridge`（apps/diy2/server/page-bridge.ts）：
//   · read_page  → page-controller 的页面快照文本（url / 页面信息 / 带编号的可交互元素）
//   · act_page   → 按快照里的编号 click / input / select，或 scroll
//   · guide_page → driver.js 高亮 + 气泡（按文字找目标，支持多步）

import { tool } from 'ai';
import { z } from 'zod';

import type { PageA11yBridge, PageActInput } from './page-bridge';

export interface PageToolsOptions {
    /** 单次页面命令超时（毫秒，缺省 8000） */
    timeoutMs?: number;
}

/** 造三个页面工具（read_page / guide_page / act_page），挂在给定的页面桥上 */
export function createPageTools(bridge: PageA11yBridge, options: PageToolsOptions = {}) {
    const timeoutMs = options.timeoutMs ?? 8000;

    return {
        read_page: tool({
            description:
                '读当前页面的快照：当前网址 / 标题 / 页面尺寸与滚动位置 + 简化 DOM（可交互元素带编号 [0]、[1]…）。' +
                '回答「页面上现在显示什么 / 某个按钮在不在 / 进度到哪」时先调它，别凭空猜；' +
                'act_page 的 index 编号也来自这份快照。',
            inputSchema: z.object({}),
            execute: async () => {
                try {
                    return { snapshot: await bridge.snapshot(timeoutMs) };
                } catch (error) {
                    throw new Error(error instanceof Error ? error.message : String(error), {
                        cause: { code: 'diy2/page-unreachable' },
                    });
                }
            },
        }),
        guide_page: tool({
            description:
                '在用户当前页面上指路（只高亮 + 气泡，不点击）：按可见文字 / aria-label / placeholder 找目标元素 → ' +
                'driver.js 高亮框 + 气泡提示。' +
                '· 单步：{text, note?}；· 多步：{steps:[{text, note?, badge?}], focus?}（依次走 tour，focus 指定从第几步开始）。' +
                '找不到的步骤会跳过并回报 found:false。',
            inputSchema: z.object({
                text: z
                    .string()
                    .min(1)
                    .optional()
                    .describe('单步：目标元素的可见文字 / aria-label / placeholder（可写一部分）'),
                note: z.string().optional().describe('单步气泡提示（缺省「点这里」）'),
                steps: z
                    .array(
                        z.object({
                            text: z.string().min(1).describe('该步目标的可见文字 / aria-label / placeholder'),
                            note: z.string().optional().describe('该步气泡提示（缺省「第 N 步」）'),
                            badge: z.string().optional().describe('自定义徽标文字（缺省按顺序 1、2、3…）'),
                        }),
                    )
                    .optional()
                    .describe('多步：一次标出多个焦点（按顺序走 tour）'),
                focus: z.number().int().min(0).optional().describe('多步时从第几步开始（0 起，缺省 0）'),
            }),
            execute: async ({ text, note, steps, focus }) => {
                if ((steps === undefined || steps.length === 0) && (text === undefined || text.trim() === '')) {
                    throw new Error('guide_page 需要 text 或非空 steps', {
                        cause: { code: 'diy2/page-guide-input' },
                    });
                }
                try {
                    return await bridge.guide(
                        {
                            ...(text === undefined ? {} : { text }),
                            ...(note === undefined ? {} : { note }),
                            ...(steps === undefined ? {} : { steps }),
                            ...(focus === undefined ? {} : { focus }),
                        },
                        timeoutMs,
                    );
                } catch (error) {
                    throw new Error(error instanceof Error ? error.message : String(error), {
                        cause: { code: 'diy2/page-guide-failed' },
                    });
                }
            },
        }),
        act_page: tool({
            description:
                '在用户当前页面上真执行操作（先 read_page 拿编号 [n]，再用编号操作；操作后可再 read_page 核对）：' +
                '· click：点编号对应的元素 → {action:"click", index}；' +
                '· input：往输入框填文字 → {action:"input", index, text}；' +
                '· select：选下拉选项 → {action:"select", index, option}；' +
                '· scroll：上下滚屏 → {action:"scroll", down?, pages?}（down 缺省 true，pages 缺省 1）。' +
                '找不到 / 失败返回 ok:false + error。',
            inputSchema: z.object({
                action: z.enum(['click', 'input', 'select', 'scroll']).describe('动作'),
                index: z
                    .number()
                    .int()
                    .min(0)
                    .optional()
                    .describe('目标编号：来自 read_page 快照里的 [编号]（click / input / select 必填）'),
                text: z.string().optional().describe('input：要输入的文字'),
                option: z.string().optional().describe('select：要选的选项文字'),
                down: z.boolean().optional().describe('scroll：true 向下（缺省）/ false 向上'),
                pages: z.number().min(0.1).max(50).optional().describe('scroll：滚几屏（缺省 1）'),
            }),
            execute: async ({ action, index, text, option, down, pages }) => {
                let input: PageActInput;
                if (action === 'scroll') {
                    input = {
                        action: 'scroll',
                        ...(down === undefined ? {} : { down }),
                        ...(pages === undefined ? {} : { pages }),
                    };
                } else {
                    if (index === undefined) {
                        throw new Error(`act_page ${action} 需要 index（来自 read_page 快照的 [编号]）`, {
                            cause: { code: 'diy2/page-act-input' },
                        });
                    }
                    if (action === 'click') input = { action: 'click', index };
                    else if (action === 'input') input = { action: 'input', index, text: text ?? '' };
                    else input = { action: 'select', index, option: option ?? '' };
                }
                try {
                    return await bridge.act(input, timeoutMs);
                } catch (error) {
                    throw new Error(error instanceof Error ? error.message : String(error), {
                        cause: { code: 'diy2/page-act-failed' },
                    });
                }
            },
        }),
    };
}
