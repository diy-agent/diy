// tools/read-image.ts —— 图片的**唯一入口**：把「读图」当成一次无历史的 tool 调用。
//
// 2026-12-07 设计决定（替换 view_image）：
//   · 图片不再进入主 transcript / 主请求。用户贴图只留「附件描述 + path」，模型需要看时
//     自己调用 read_image；
//   · read_image 内部只发一次 `generateText`：一条新的 user message（question + image），
//     没有 system / persona / tools / steering / 主历史。视觉模型只是一个 stateless 函数；
//   · 返回 text 作为 tool result；主 transcript 只留文字结论 + ref。
//
// 原因：调试 UI 时会频繁截图，图片进主历史会让每个 step / turn 都重传 base64，请求体越滚
// 越大；国内网络不稳定，上传体积和时延比 token 费用更先成为问题。独立请求只携带一张图和
// 一个问题，主历史只带文字。
//
// 不要退回把 file/image part 放进 tool result：OpenAI-compatible chat 没有标准 tool-image，
// ai-sdk 默认会 JSON.stringify 成数字字符串，模型看不懂且请求体/token 爆炸。

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

import { generateText, tool } from 'ai';
import { z } from 'zod';

import type { ReadImageOptions, VisionReadInput, VisionReadResult } from '@diy-agent/agent-tools-contracts';
import { os } from '@diy-agent/os';


import {
    modelOf,
    modelRatesOf,
    parseModelKey,
    reasoningEffortsOf,
} from '@diy-agent/model-runtime';
import type { ModelPricing } from '@diy-agent/llm-provider/cost';
import type { ProviderStrategies } from '@diy-agent/llm-provider/strategies';
import { endChildSpan, startChildSpan } from '@diy-agent/agent';
import { imageSizeOf, sniffMime } from '@diy-agent/attachment';

/** 单张图送进 vision 请求前的上限（不落 transcript，但仍是一次请求体） */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** 视觉请求的输出上限：读图结论通常几百字，再多就是模型在写散文 */
const MAX_VISION_OUTPUT_TOKENS = 4096;

/**
 * 送 vision 前把长边压到这个值。
 *
 * 实测（2026-12-07，deepseek-v4.1-flash / commandcode）：1280×900 的整屏截图会让模型把
 * 输出预算全花在 reasoning 上、正文为空；缩到 1024×720 后稳定返回文字。
 */
const MAX_VISION_EDGE = 1024;

const execFileAsync = promisify(execFile);

/**
 * 把看过的图拷进 blobs 的入口（由 chat 注入）。
 *
 * 工具自己不做：它不知道 home（blobs 根在哪），也不该直接碰盘 ——
 * chat 已经有 `defaultAttachmentReader` 那套 home → blobs 的约定，写侧跟着它走。
 * 不传 = 图只进这次 vision 请求，人不进图库（测试 / 无 app 宿主的降级）。
 */
interface PreparedVisionImage {
    bytes: Uint8Array;
    mime: string;
    filename: string;
    cleanup: () => Promise<void>;
}

/**
 * 送 vision 前的归一化：长边 > 1024 时缩一张临时图。
 *
 * 跨平台顺序：
 *   ① macOS `sips`（系统自带，不引入依赖）；
 *   ② 可选 `sharp`（require 动态取，未安装则跳过）；
 *   ③ 可选 `ffmpeg`（有就用作最后兜底）。
 * 都不行 ⇒ 原图；不会因为缩图失败让读图直接挂掉。
 */
async function prepareVisionImage(path: string, mime: string): Promise<PreparedVisionImage> {
    const original = new Uint8Array(await readFile(path));
    const size = imageSizeOf(original);
    if (size === undefined || Math.max(size.width, size.height) <= MAX_VISION_EDGE) {
        return { bytes: original, mime, filename: basename(path), cleanup: async () => {} };
    }

    const dir = await mkdtemp(join(tmpdir(), 'diy-vision-'));
    try {
        const resized = await resizeForVision(path, size, dir);
        if (resized !== undefined) {
            return {
                bytes: resized.bytes,
                mime: resized.mime,
                filename: basename(path),
                cleanup: () => rm(dir, { recursive: true, force: true }),
            };
        }
    } catch {
        /* 下面统一清理并回退原图 */
    }
    await rm(dir, { recursive: true, force: true });
    return { bytes: original, mime, filename: basename(path), cleanup: async () => {} };
}

interface ResizeSize {
    width: number;
    height: number;
}

/** 把临时目录里的输出读成图片字节；格式以嗅探为准。 */
async function readResized(out: string): Promise<{ bytes: Uint8Array; mime: string } | undefined> {
    const bytes = new Uint8Array(await readFile(out));
    const mime = sniffMime(bytes);
    return mime.startsWith('image/') ? { bytes, mime } : undefined;
}

async function resizeForVision(
    path: string,
    size: ResizeSize,
    dir: string,
): Promise<{ bytes: Uint8Array; mime: string } | undefined> {
    const landscape = size.width >= size.height;
    const out = join(dir, 'image.png');

    // ① macOS sips（能力位说系统带这个工具；不可用就跳至② sharp）
    if (os.caps.sips) {
        try {
            await execFileAsync('sips', ['-Z', String(MAX_VISION_EDGE), path, '--out', out], { timeout: 5_000 });
            const bytes = await readResized(out);
            if (bytes !== undefined) return bytes;
        } catch {
            /* 依次尝试后面的 */
        }
    }

    // ② sharp（可选依赖；没有就跳过）
    try {
        const require = createRequire(import.meta.url);
        const sharp = require('sharp') as {
            (input: Uint8Array): {
                resize: (options: { width?: number; height?: number; fit: 'inside' }) => {
                    png: () => { toBuffer: () => Promise<Uint8Array> };
                };
            };
        };
        const raw = await sharp(new Uint8Array(await readFile(path)))
            .resize({ width: MAX_VISION_EDGE, height: MAX_VISION_EDGE, fit: 'inside' })
            .png()
            .toBuffer();
        const bytes = new Uint8Array(raw);
        const mime = sniffMime(bytes);
        if (mime.startsWith('image/')) return { bytes, mime };
    } catch {
        /* 没装 sharp / native 加载失败 */
    }

    // ③ ffmpeg（可选；`scale=长边:-2` 保持宽高比）
    try {
        const filter = landscape ? `scale=${MAX_VISION_EDGE}:-2` : `scale=-2:${MAX_VISION_EDGE}`;
        await execFileAsync('ffmpeg', ['-y', '-loglevel', 'error', '-i', path, '-vf', filter, '-frames:v', '1', out], {
            timeout: 8_000,
        });
        return await readResized(out);
    } catch {
        return undefined;
    }
}

export function readImageTool(options: ReadImageOptions) {
    return tool({
        description:
            '**何时用**：用户消息里出现 [图片附件]，或要读本地截图 / 照片 / 图表时用。' +
            '读取本地图片（截图 / 照片 / 图表）—— 由视觉模型读图，返回文字结论。' +
            '用户消息里出现 [图片附件] 时必须先调用本工具，再回答。' +
            '**看图只走本工具**：不要用 bash + curl 直接请求模型端点（绕开对话上下文，既白花 token，人也不知道你看了什么）。' +
            'question 必填：写清要读什么（文字 / 布局 / 颜色 / 是否存在某个控件）。',
        inputSchema: z.object({
            path: z.string().min(1).describe('图片文件绝对路径（用户附件描述里会给）'),
            question: z.string().min(1).describe('必填：要向视觉模型问什么、提取什么；不要留空'),
        }),
        execute: async ({ path, question }, { abortSignal }) => {
            const info = await stat(path).catch(() => undefined);
            if (info === undefined) throw new Error(`没有这个文件：${path}`);
            if (!info.isFile()) throw new Error(`不是文件：${path}`);
            if (info.size === 0) throw new Error(`文件是空的：${path}`);
            if (info.size > MAX_IMAGE_BYTES) {
                throw new Error(`图太大（${(info.size / 1024 / 1024).toFixed(1)} MB > 8 MB）：先缩图再读`);
            }

            const original = new Uint8Array(await readFile(path));
            const mime = sniffMime(original);
            if (!mime.startsWith('image/')) {
                throw new Error(`${path} 不是图片（嗅探到 ${mime}）—— 只支持图片`);
            }

            // 拷一份进 blobs：人也要看得见这张图。失败不连累读图。
            const ref =
                options.adopt === undefined
                    ? undefined
                    : await options.adopt({ bytes: original, name: basename(path), mime, path }).catch(() => undefined);

            const prepared = await prepareVisionImage(path, mime);
            try {
                // ★ 唯一一次图片进入模型请求：无 system / tools / 主历史，只有这一条 user message。
                let text: string;
                if (options.runVision === undefined) {
                    const vision = await defaultVisionRead(
                        {
                            modelKey: options.modelKey,
                            sessionId: options.sessionId,
                            question,
                            bytes: prepared.bytes,
                            mime: prepared.mime,
                            filename: prepared.filename,
                            ...(abortSignal === undefined ? {} : { signal: abortSignal }),
                            ...(options.onRequest === undefined ? {} : { onRequest: options.onRequest }),
                        },
                        { pricing: options.pricing, providerStrategies: options.providerStrategies },
                    );
                    text = vision.text;
                    if (vision.usage !== undefined) {
                        options.onUsage?.(vision.usage, {
                            ...(vision.durationMs === undefined ? {} : { durationMs: vision.durationMs }),
                            ...(vision.startedAt === undefined ? {} : { startedAt: vision.startedAt }),
                            ...(vision.finishReason === undefined ? {} : { finishReason: vision.finishReason }),
                        });
                    }
                } else {
                    text = await options.runVision({
                        modelKey: options.modelKey,
                        sessionId: options.sessionId,
                        question,
                        bytes: prepared.bytes,
                        mime: prepared.mime,
                        filename: prepared.filename,
                        ...(abortSignal === undefined ? {} : { signal: abortSignal }),
                    });
                }

                const conclusion = text.trim();
                if (conclusion === '') {
                    throw new Error(
                        '视觉模型没有返回文字结论（可能图片过大、输出上限耗尽，或该模型不支持图片）；' +
                            '请缩图后重试，或在设置里换一个 visionModel。',
                    );
                }

                return {
                    type: 'text' as const,
                    value: `[read_image ${basename(path)}]\n${conclusion}`,
                    ...(ref === undefined ? {} : { attachments: [ref] }),
                };
            } finally {
                await prepared.cleanup();
            }
        },
    });
}

/** 缺省 vision 调用：一条 user message，无 system / tools / 主历史 */
async function defaultVisionRead(
    input: VisionReadInput,
    deps: { pricing: ModelPricing; providerStrategies: ProviderStrategies },
): Promise<VisionReadResult> {
    const parsed = parseModelKey(input.modelKey);
    const provider = parsed.provider;
    // `diy.vision.request` span（2026-12-19）：debug 页签的 span 树里，读图请求要挂在
    // `diy.tool.read_image` 下（agent.ts 把工具 execute 包进了 tool span 的 active context）。
    // 它不是主模型请求：不叫 `diy.llm.request`、不进主请求序号（执行表里仍单列 vision）。
    const span = startChildSpan('diy.vision.request', {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': parsed.model,
        'gen_ai.provider.name': provider,
        'gen_ai.system': provider,
        'diy.llm.model': parsed.model,
        'diy.llm.provider': provider,
        'diy.model.key': input.modelKey,
    });
    // 先查 models.dev 的 effort 档位：没有 off/none 就不要发 reasoning_effort（xiaomi 实测会 400）。
    // 没 off 的模型用默认档；把 maxOutputTokens 放宽，让默认 reasoning 也有机会把正文写出来。
    const efforts = reasoningEffortsOf(input.modelKey);
    const canDisableReasoning = efforts.includes('off') || efforts.includes('none');
    let result: Awaited<ReturnType<typeof generateText>>;
    const startedAt = Date.now();
    try {
        result = await generateText({
            model: modelOf(input.modelKey, {
                sessionId: input.sessionId,
                providerStrategies: deps.providerStrategies,
                ...(input.onRequest === undefined ? {} : { onRequest: input.onRequest }),
            }),
            messages: [
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: input.question },
                        {
                            type: 'file',
                            mediaType: input.mime,
                            data: input.bytes,
                            filename: input.filename,
                        },
                    ],
                },
            ],
            maxOutputTokens: MAX_VISION_OUTPUT_TOKENS,
            maxRetries: 0,
            ...(canDisableReasoning ? { providerOptions: { [provider]: { reasoningEffort: 'off' } } } : {}),
            ...(input.signal === undefined ? {} : { abortSignal: input.signal }),
        });
        if (result.usage.inputTokens !== undefined) {
            span.setAttribute('gen_ai.usage.input_tokens', result.usage.inputTokens);
            span.setAttribute('diy.llm.input_tokens', result.usage.inputTokens);
        }
        if (result.usage.outputTokens !== undefined) {
            span.setAttribute('gen_ai.usage.output_tokens', result.usage.outputTokens);
            span.setAttribute('diy.llm.output_tokens', result.usage.outputTokens);
        }
        const durationMs = Date.now() - startedAt;
        span.setAttribute('diy.llm.ms', durationMs);
        const usage0 = result.usage;
        if (result.finishReason !== undefined) {
            span.setAttribute('diy.llm.finish_reason', String(result.finishReason));
        }
        // 花费：与主请求 / DB 请求账同一份价目与峰谷倍率（口径 A：外部 trace 也能看到金额）
        const rates = modelRatesOf(input.modelKey);
        const cost =
            rates?.cost === undefined
                ? undefined
                : deps.pricing.costOf(
                      rates.cost,
                      {
                          inputTokens: usage0.inputTokens ?? 0,
                          outputTokens: usage0.outputTokens ?? 0,
                          ...(usage0.inputTokenDetails.cacheReadTokens === undefined
                              ? {}
                              : { cacheReadTokens: usage0.inputTokenDetails.cacheReadTokens }),
                          ...(usage0.inputTokenDetails.cacheWriteTokens === undefined
                              ? {}
                              : { cacheWriteTokens: usage0.inputTokenDetails.cacheWriteTokens }),
                      },
                      { providerId: rates.providerId, modelId: rates.modelId, at: new Date() },
                  );
        if (cost !== undefined) span.setAttribute('gen_ai.usage.cost', cost);
        endChildSpan(span);
        return {
            text: result.text,
            usage: {
                inputTokens: usage0.inputTokens ?? 0,
                outputTokens: usage0.outputTokens ?? 0,
                ...(usage0.inputTokenDetails.cacheReadTokens === undefined
                    ? {}
                    : { cacheReadTokens: usage0.inputTokenDetails.cacheReadTokens }),
                ...(usage0.inputTokenDetails.cacheWriteTokens === undefined
                    ? {}
                    : { cacheWriteTokens: usage0.inputTokenDetails.cacheWriteTokens }),
            },
            durationMs,
            startedAt,
            ...(result.finishReason === undefined ? {} : { finishReason: String(result.finishReason) }),
        };
    } catch (error) {
        endChildSpan(span, error);
        throw error;
    }
}
