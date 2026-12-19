// loop-modes.ts —— Loop「工作模式」的定义与存储（`<home>/loop-modes.json`）。
//
// 一个 loop 模式 = { id, name, text }：
//   · id   —— `/loop:<id>` 与房间对话模式选择用的键（[a-z0-9-]；内置 open / dev-review 不可占）；
//   · name —— 模式选择器 / 配置页上显示的名字；
//   · text —— 工作模式文本：每轮附加给 agent 的策略文本（指挥它怎么推进、怎么用 loop_report.next）。
//
// 内置模式（open / dev-review）在代码里，不出现在这个文件里、不可删改；
// 自定义模式增删改查走设置 → Loop 模式页（RPC `loopModes.*`），写这份文件 + 同步进程内策略表。
//
// 为什么存文件而不是 sqlite：和 compact.json / model.yaml 同一层（实例配置，不是房间数据），
// 手动改文件也认；重启后下次启动读回来。

import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** 自定义 loop 模式定义（落盘形状） */
export interface LoopModeDef {
    id: string;
    name: string;
    text: string;
}

/** 下发给界面的 loop 模式视图（内置模式带 builtin: true + desc） */
export interface LoopModeView extends LoopModeDef {
    builtin?: boolean;
    desc?: string;
}

/** 内置模式 id：不可删、不可覆盖 */
export const BUILTIN_LOOP_MODE_IDS = ['open', 'dev-review'] as const;

export const LOOP_MODES_FILE = 'loop-modes.json';

export const LOOP_MODE_NAME_MAX = 80;
export const LOOP_MODE_TEXT_MAX = 40_000;

/** id 的合法形状（与 `/loop:<id>` 的解析正则一致） */
const LOOP_MODE_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

export function isBuiltinLoopModeId(id: string): boolean {
    return (BUILTIN_LOOP_MODE_IDS as readonly string[]).includes(id);
}

export function isValidLoopModeId(id: string): boolean {
    return LOOP_MODE_ID_RE.test(id) && !isBuiltinLoopModeId(id);
}

/** 内置模式清单（open 的文本由调用方传 OPEN_LOOP_HINT；dev-review 是固定流程没有可编辑文本） */
export function builtinLoopModes(openText: string): LoopModeView[] {
    return [
        { id: 'open', name: 'Loop 模式', text: openText, builtin: true },
        {
            id: 'dev-review',
            name: '开发复审（dev-review）',
            text: '',
            builtin: true,
            desc: '内置固定流程：开发 → 复审（不通过打回）→ 交付（完成权在策略；用 /loop:dev-review 或选择它）',
        },
    ];
}

function validDef(value: unknown): LoopModeDef | undefined {
    if (typeof value !== 'object' || value === null) return undefined;
    const raw = value as Partial<LoopModeDef>;
    if (typeof raw.id !== 'string' || typeof raw.name !== 'string' || typeof raw.text !== 'string') return undefined;
    if (!isValidLoopModeId(raw.id) || raw.name.trim() === '' || raw.text.trim() === '') return undefined;
    return { id: raw.id, name: raw.name.trim(), text: raw.text };
}

/** 读 `<home>/loop-modes.json`（文件不存在 / 损坏 → 空清单，不阻塞启动） */
export async function readLoopModes(home: string): Promise<LoopModeDef[]> {
    let raw: string;
    try {
        raw = await readFile(join(home, LOOP_MODES_FILE), 'utf8');
    } catch {
        return [];
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return [];
    }
    const list = (parsed as { modes?: unknown } | null)?.modes;
    if (!Array.isArray(list)) return [];
    const seen = new Set<string>();
    const out: LoopModeDef[] = [];
    for (const item of list) {
        const def = validDef(item);
        if (def === undefined || seen.has(def.id)) continue;
        seen.add(def.id);
        out.push(def);
    }
    return out;
}

export async function writeLoopModes(home: string, modes: readonly LoopModeDef[]): Promise<void> {
    const body = JSON.stringify({ modes }, null, 2);
    await writeFile(join(home, LOOP_MODES_FILE), `${body}\n`, 'utf8');
}

/** 生成一个新模式 id（`mode-xxxxxx`，避开内置与已有） */
export function newLoopModeId(existing: Iterable<string>): string {
    const taken = new Set(existing);
    for (let i = 0; i < 32; i += 1) {
        const id = `mode-${randomBytes(3).toString('hex')}`;
        if (!taken.has(id)) return id;
    }
    return `mode-${Date.now().toString(36)}`;
}

function validateNameAndText(input: { name: string; text: string }): { name: string; text: string } {
    const name = input.name.trim();
    const text = input.text.trim();
    if (name === '') throw new Error('模式名称不能为空', { cause: { code: 'loopModes/bad-name' } });
    if (name.length > LOOP_MODE_NAME_MAX) {
        throw new Error(`模式名称过长（最多 ${String(LOOP_MODE_NAME_MAX)} 字）`, {
            cause: { code: 'loopModes/bad-name' },
        });
    }
    if (text === '') throw new Error('模式文本不能为空', { cause: { code: 'loopModes/bad-text' } });
    if (text.length > LOOP_MODE_TEXT_MAX) {
        throw new Error(`模式文本过长（最多 ${String(LOOP_MODE_TEXT_MAX)} 字）`, {
            cause: { code: 'loopModes/bad-text' },
        });
    }
    return { name, text };
}

/**
 * 新建 / 修改一个自定义模式；回整张自定义清单。
 *   · 不给 id = 新建（服务端发 `mode-xxxxxx`）；
 *   · 给 id = 改已有的（不存在则按该 id 新建，但 id 必须合法且不能占内置 id）。
 */
export async function saveLoopMode(
    home: string,
    input: { id?: string; name: string; text: string },
): Promise<{ mode: LoopModeDef; modes: LoopModeDef[] }> {
    const { name, text } = validateNameAndText(input);
    const modes = await readLoopModes(home);
    if (input.id !== undefined) {
        if (isBuiltinLoopModeId(input.id)) {
            throw new Error('内置 loop 模式不可修改', { cause: { code: 'loopModes/builtin' } });
        }
        if (!LOOP_MODE_ID_RE.test(input.id)) {
            throw new Error(`模式 id 不合法：${input.id}（小写字母 / 数字 / 连字符）`, {
                cause: { code: 'loopModes/bad-id' },
            });
        }
    }
    const id = input.id ?? newLoopModeId([...BUILTIN_LOOP_MODE_IDS, ...modes.map((mode) => mode.id)]);
    const existingIndex = modes.findIndex((mode) => mode.id === id);
    const next: LoopModeDef = { id, name, text };
    if (existingIndex >= 0) modes[existingIndex] = next;
    else modes.push(next);
    await writeLoopModes(home, modes);
    return { mode: next, modes };
}

/** 删除一个自定义模式；回剩下的自定义清单 */
export async function removeLoopMode(home: string, id: string): Promise<LoopModeDef[]> {
    if (isBuiltinLoopModeId(id)) {
        throw new Error('内置 loop 模式不可删除', { cause: { code: 'loopModes/builtin' } });
    }
    const modes = await readLoopModes(home);
    const rest = modes.filter((mode) => mode.id !== id);
    if (rest.length === modes.length) {
        throw new Error(`没有这个 loop 模式：${id}`, { cause: { code: 'loopModes/not-found' } });
    }
    await writeLoopModes(home, rest);
    return rest;
}

/** 整张视图清单（内置 + 自定义） */
export function loopModeViewsOf(openText: string, custom: readonly LoopModeDef[]): LoopModeView[] {
    return [...builtinLoopModes(openText), ...custom.map((mode) => ({ ...mode, builtin: false }))];
}
