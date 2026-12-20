// format.tsx —— 聊天渲染用的纯格式化工具（批 19 / u63-a：从 entity-chat Surface / model.ts 原样搬来）。
//
// 只搬不改：工具入参 / 输出 / 意图 / cwd / 外置预览的文本拼装，以及时间显示口径。

import type { ReactNode } from 'react';

import { ChatTime } from '../bot-avatar';

import type { ToolOutputRef } from '@diy-agent/chat-core';
import { parseBashHead } from '@diy-agent/chat-core';

import { toYamlDisplay } from './yaml';

export const TOOL_STATUS = { running: 'running', ok: 'ok', error: 'error' } as const;

/** 消息时间：沿用 bot-avatar 已有的口径（ChatTime 同一个 span/title） */
export function Time({ at }: { at: number | undefined }): ReactNode {
    return <ChatTime at={at} />;
}

export function inputOf(args: unknown): { label: string; text: string } | undefined {
    if (args === undefined || args === null) return undefined;
    if (typeof args === 'string') return args === '' ? undefined : { label: '入参', text: args };
    if (typeof args !== 'object') return { label: '入参', text: String(args) };
    const record = args as Record<string, unknown>;
    const known: Array<[key: string, label: string]> = [
        ['command', '命令'],
        ['cmd', '命令'],
        ['script', '脚本'],
        ['file_path', '路径'],
        ['path', '路径'],
        ['query', '查询'],
        ['pattern', '模式'],
        ['url', '地址'],
        ['content', '内容'],
        ['new_string', '新内容'],
        ['old_string', '原内容'],
    ];
    for (const [key, label] of known) {
        const value = record[key];
        if (typeof value !== 'string' || value === '') continue;
        const rest = Object.entries(record).filter(
            ([other, item]) => other !== key && other !== 'description' && item !== undefined,
        );
        return {
            label,
            text:
                rest.length === 0
                    ? value
                    : `${value}\n\n（附带参数）\n${toYamlDisplay(Object.fromEntries(rest))}`,
        };
    }
    return { label: '入参', text: stringify(args) };
}

export function outputOf(result: unknown): { label: string; text: string; failed: boolean } | undefined {
    if (result === undefined || result === null) return undefined;
    if (typeof result === 'string') return result === '' ? undefined : { label: '输出', text: result, failed: false };
    if (typeof result !== 'object') return { label: '输出', text: String(result), failed: false };
    const record = result as Record<string, unknown>;
    if (record.type === 'content' && Array.isArray(record.value)) {
        const text = (record.value as Array<{ type?: string; text?: unknown }>)
            .filter((part) => part.type === 'text' && typeof part.text === 'string')
            .map((part) => String(part.text))
            .join('\n')
            .trim();
        return text === '' ? undefined : { label: '输出', text, failed: false };
    }
    const stdout = typeof record.stdout === 'string' ? record.stdout : undefined;
    const stderr = typeof record.stderr === 'string' ? record.stderr : undefined;
    const error = typeof record.error === 'string' ? record.error : undefined;
    const rest = Object.entries(record).filter(
        ([key]) => !['stdout', 'stderr', 'error'].includes(key) && record[key] !== undefined,
    );
    const parts: string[] = [];
    if (stdout !== undefined && stdout !== '') parts.push(stdout);
    if (stderr !== undefined && stderr !== '') parts.push(`stderr:\n${stderr}`);
    if (error !== undefined && error !== '') parts.push(`错误:\n${error}`);
    if (parts.length === 0) return { label: '输出', text: stringify(result), failed: false };
    if (rest.length > 0) parts.push(`（其他）\n${toYamlDisplay(Object.fromEntries(rest))}`);
    return { label: error !== undefined ? '错误' : '输出', text: parts.join('\n\n'), failed: error !== undefined };
}

export function intentOf(args: unknown): string | undefined {
    if (args === null || typeof args !== 'object') return undefined;
    const v = (args as Record<string, unknown>).description;
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

export function shortPath(path: string): string {
    return path.replace(/^\/(?:Users|home)\/[^/]+/, '~');
}

/** 输出统计文案：「输出 · 1KB / 17 行」（字节按 1024 进制，行数带千位分隔） */
export function outputStatOf(bytes: number, lines: number): string {
    const size =
        bytes >= 1024 * 1024
            ? `${(bytes / 1048576).toFixed(1)}MB`
            : bytes >= 1024
              ? `${Math.round(bytes / 1024)}KB`
              : `${bytes}B`;
    return `输出 · ${size} / ${lines.toLocaleString()} 行`;
}

/** UTF-8 字节数（界面 / Node 都有 TextEncoder） */
export function bytesOfText(text: string): number {
    return new TextEncoder().encode(text).length;
}

/** 行数（末尾换行不算多一行；空串 = 0 行） */
export function linesOfText(text: string): number {
    if (text === '') return 0;
    return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

export function offloadedOf(
    output: ToolOutputRef | undefined,
    stripShellHead = false,
): { label: string; text: string; failed: boolean } | undefined {
    if (output === undefined) return undefined;
    const head = stripShellHead
        ? (parseBashHead(output.preview.head)?.body ?? output.preview.head)
        : output.preview.head;
    const text = output.preview.tail === '' ? head : `${head}\n\n……（中间省略）……\n\n${output.preview.tail}`;
    return { label: outputStatOf(output.bytes, output.lines), text, failed: false };
}

export function stringify(value: unknown): string {
    try {
        return toYamlDisplay(value);
    } catch {
        return String(value);
    }
}
