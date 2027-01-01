// tool-output.ts —— 单条工具输出的**投递层截断**（diy 宿主侧，##127 的同一条规矩）
//
// 预算与 marker 全部来自 `@diy-agent/tools` 的 `capToolOutput`（2000 行 / 64KB、头尾各半、
// marker 同构）—— 这里**只补「原文写哪」这个目录约定**：`<home>/toolout/<toolCallId>.txt`，
// 路径写进 marker 的 `resume`，模型不够自己 `read` 回取。
//
// 为什么必须挂在 `toModelOutput` 而不是 execute / 历史入账处（踩过的坑，2026-11-25）：
//   · execute 的返回值是原文（UI / ops / 审计都从它取），在那里裁 = 全量当场丢；
//   · 挂在**历史入账**（原来的 `tools/clip.ts`，`onStepTranscript`）只收拾"下一轮"——
//     同一次 generateText 里 SDK 自己攒的 messages 拿到的是**原文**，一步读完一个大文件
//     就能把这一轮直接顶爆（实测：`grep -rn` 撞上 4.5MB 的 sourcemap，请求当场
//     context_length_exceeded，压缩管不到轮内）。投递层是唯一"每条工具结果进模型前"的钩子。
//
// 落盘失败不假装成功：退化成不带 `resume` 的 marker（模型至少知道被裁了、这次取不回）。

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { capToolOutput, markBashTruncated, TOOL_OUTPUT_POLICY, TOOL_OUTPUT_POLICY_KEEP_LINES } from '@diy-agent/tools';

import { safeName, toolOutputRelPath } from '@diy-agent/agent/output-store';

/** 旧目录（`<home>/toolout`）：没有房间上下文时的兜底；新落位统一走 `runs/tool/…` */
export function toolOutDir(home: string | undefined): string | undefined {
    return home === undefined ? undefined : path.join(home, 'toolout');
}

/**
 * 造一个投递层截断器（`toModelOutput` 的实现）。
 *
 * 未超限 ⇒ 原样返回（逐字符不变，不砸缓存）；超限 ⇒ 头尾 + marker + 原文落盘。
 * bash 结果头里的 `truncated: false` 在真截断时改写成 true（`markBashTruncated`，
 * 别的工具的输出没有那个头，原样返回）。
 */
export function createToolOutputCapper(options: { readonly home?: string; readonly chatId?: string } = {}): (
    text: string,
    toolCallId: string,
    /** 按工具微调策略（今天唯一一档：不裁单行，见 `TOOL_OUTPUT_POLICY_KEEP_LINES`） */
    perCall?: { readonly keepLongLines?: boolean },
) => Promise<string> {
    const root = options.home;
    const dir = toolOutDir(options.home);
    return async (text, toolCallId, perCall) => {
        // 单行上限只防「一行就是一整份产物」；已有行窗口的工具（read）不适用，见策略的注释
        const policy = perCall?.keepLongLines === true ? TOOL_OUTPUT_POLICY_KEEP_LINES : TOOL_OUTPUT_POLICY;
        // 先探一次（只在真要裁的时候才写盘，免得给每条小输出建文件）
        const probe = capToolOutput(text, { policy });
        if (!probe.clipped) return text;
        // 截断记录（#334 u3）：把 gap 换算进 bash 头（`truncated: { offset, size, resume }`）；
        // 非 bash 输出（没有头）⇒ markBashTruncated 原样返回。
        const markOf = (out: {
            text: string;
            gap?: { offset: number; size: number };
            origPath?: string;
        }): string =>
            out.gap === undefined
                ? out.text
                : markBashTruncated(out.text, {
                      gap: out.gap,
                      ...(out.origPath === undefined ? {} : { resume: out.origPath }),
                  });
        if (dir === undefined) return markOf(probe);

        // **与投影层同一个路径函数**（`runs/tool/<日>/<房间>/<id>.txt`）：
        // 两边各算各的会把同一份原文写两份 —— 投影层先写、投递层再覆盖同内容，等于白写一次。
        // 没有房间上下文（老调用方）⇒ 退回 `<home>/toolout/`，只当兼容。
        const file =
            options.chatId === undefined || root === undefined
                ? path.join(dir!, `${safeName(toolCallId)}.txt`)
                : path.join(root, ...toolOutputRelPath(options.chatId, Date.now(), toolCallId).split('/'));
        try {
            await mkdir(path.dirname(file), { recursive: true });
            await writeFile(file, text, 'utf8');
        } catch {
            return markOf(probe);
        }
        return markOf(capToolOutput(text, { policy, writeOriginal: () => file }));
    };
}
