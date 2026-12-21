// case-capture.ts —— 出事那一轮留成一份 case（请求摘要 + 四时刻 + 响应帧开头 + 失败事实）。
//
// 为什么要产品自己留：产品里只有「日志一行四时刻」和「错误卡一句话」，**响应字节从来没留过**
// （`traffic` 只记请求体与 ttfb）。于是「流到一半断」「首字节之前静默了 96s」这类事只能靠
// dev 仓的代理现场录 —— 而线上撞到的那些，事后一个字节都拿不回来。
//
// 纪律（都不满足就别做这个功能）：
//   · **只留失败**（`run.failed` 那几条路径），成功的轮次一个字节都不写；
//   · **只留开头一截**（`CAPTURE_BYTES` = 16KB），够看清「吐了什么、断在哪」；
//   · **不存请求体**（里面有用户的原话与工具输出，属于会话数据，不该抄第二份）；
//   · **写失败不影响这一轮**（诊断是旁路）；
//   · **有上限**（`MAX_CASES` = 200 份，按写入时间淘汰最旧的）。
//
// 怎么把这里留的东西**演一遍**：dev 仓 `./sha.sh chaos import <home>/cases` 会把它转成可重放的
// chaos case（`replay` 脱网重放），有损的地方（帧边界已丢、只有开头一截）逐条打印 ——
// 见 dev 仓 `pkgs/dev-chaos-core/README.md` 的「从产品 case 重放」。

import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { localISOString } from '@diy-agent/time';

import type { ErrorFacts } from '@diy-agent/protocol';

import type { LlmTiming } from '@diy-agent/model-runtime';

/** 留档目录名（相对数据根）：`<home>/cases/<code>/<turnId>.json` */
const DIR = 'cases';
/** 最多留多少份（按文件 mtime 淘汰最旧的） */
const MAX_CASES = 200;

export interface CapturedCase {
    readonly at: number;
    readonly turnId: string;
    readonly modelKey: string;
    readonly facts: ErrorFacts;
    /** 最后一次模型请求的四时刻 + 响应帧开头（没发出去就没有） */
    readonly timing?: LlmTiming;
    /** 这一轮已经产出的字数（判断「断在开头还是断在结尾」） */
    readonly producedChars?: number;
}

/** `gateway/429` → `gateway_429`（一个 code 一个目录，扫的时候一眼看得出是哪类） */
function caseDir(code: string): string {
    return code.replace(/[^\w.-]+/g, '_');
}

export function casePath(home: string, code: string, turnId: string): string {
    return join(home, DIR, caseDir(code), `${turnId.replace(/[^\w.-]+/g, '_')}.json`);
}

/**
 * 写一份 case。**永不抛**（诊断是旁路），写完顺手淘汰超量的旧文件。
 *
 * 返回落盘路径；不写（没 home / 写失败）返回 undefined。
 */
export function captureCase(home: string | undefined, captured: CapturedCase): string | undefined {
    if (home === undefined) return undefined;
    try {
        const path = casePath(home, captured.facts.code, captured.turnId);
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(
            path,
            `${JSON.stringify(
                {
                    at: localISOString(new Date(captured.at)),
                    turnId: captured.turnId,
                    modelKey: captured.modelKey,
                    code: captured.facts.code,
                    origin: captured.facts.origin,
                    retryable: captured.facts.retryable,
                    ...(captured.facts.httpStatus === undefined ? {} : { httpStatus: captured.facts.httpStatus }),
                    ...(captured.producedChars === undefined ? {} : { producedChars: captured.producedChars }),
                    ...(captured.facts.raw === undefined ? {} : { raw: captured.facts.raw }),
                    ...(captured.timing === undefined
                        ? {}
                        : {
                              timing: {
                                  at: localISOString(new Date(captured.timing.at)),
                                  url: captured.timing.url,
                                  headersMs: captured.timing.headersMs,
                                  firstChunkMs: captured.timing.firstChunkMs ?? null,
                                  totalMs: captured.timing.totalMs,
                                  bytes: captured.timing.bytes,
                                  outcome: captured.timing.outcome,
                                  ...(captured.timing.status === undefined ? {} : { status: captured.timing.status }),
                                  ...(captured.timing.code === undefined ? {} : { errno: captured.timing.code }),
                                  // 响应帧开头（回放用；没收到任何字节就没有这一项）
                                  ...(captured.timing.head === undefined ? {} : { head: captured.timing.head }),
                              },
                          }),
                },
                null,
                2,
            )}\n`,
            'utf8',
        );
        pruneCases(home, MAX_CASES);
        return path;
    } catch {
        return undefined;
    }
}

/** 只留最近的 `MAX_CASES` 份（按 mtime 淘汰最旧的）；返回删掉几份 */
export function pruneCases(home: string, max: number): number {
    try {
        const root = join(home, DIR);
        const files: { path: string; at: number }[] = [];
        for (const kind of readdirSync(root)) {
            const dir = join(root, kind);
            let names: string[];
            try {
                names = readdirSync(dir);
            } catch {
                continue;
            }
            for (const name of names) {
                if (!name.endsWith('.json')) continue;
                const path = join(dir, name);
                try {
                    files.push({ path, at: statSync(path).mtimeMs });
                } catch {
                    /* 并发删掉了就算了 */
                }
            }
        }
        if (files.length <= max) return 0;
        // 旧 → 新，超出的从头删
        files.sort((left, right) => left.at - right.at);
        let removed = 0;
        for (const file of files.slice(0, files.length - max)) {
            try {
                rmSync(file.path, { force: true });
                removed += 1;
            } catch {
                /* 删不掉不影响这一轮 */
            }
        }
        return removed;
    } catch {
        return 0;
    }
}
