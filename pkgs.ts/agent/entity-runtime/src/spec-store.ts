// spec-store.ts —— 工作流定义**落盘**：一个 spec = 一个目录，一次发布 = 一个版本目录（2026-12-06，u164/u165）。
//
// 用户定的模型：
//   「内置流程发布后的app是没办法直接改动git库的，所以内置的才是模版，初始化时把模版复制到
//     生产环境目录的对应目录 ~/.diy2/flow/specs/<每个定义放到一个目录>/版本/yaml文件，
//     因为flow可能还有其他资源，导入后就可以编辑了，而且每次编辑发布后形成新的版本，用以对比差异」
//   「每个工作流是一个完整的目录，包括可能对应的内置资源」
//
// 于是磁盘形状是：
//
//   <home>/flow/specs/
//     dev-review/            ← 一个工作流 = 一个目录（不是单文件：还可能有别的资源）
//       1/
//         spec.yaml          ← 入口：阶段序列等定义
//         （其它资源）        ← 提示词模板 / 脚本 / 示例…由 spec 自己决定
//       2/
//         spec.yaml
//
// 为什么版本目录而不是单文件覆盖：
//   用户的话就是理由 —— 「每次编辑发布后形成新的版本，**用以对比差异**」。
//   覆盖式保存等于没有历史，diff 无从谈起。
//
// 为什么内置叫「模版」：它在 git 里、app 发版后改不了。初始化时**拷贝**一份到生产目录，
// 之后两边就没关系了 —— 这正是模版的语义（与 u153 的 spec 不矛盾：u153 说的是
// 「run 用的那份可编辑定义」，模版是它的起点）。
//
// 与 `flow_specs` 表的关系（过渡期）：表里那份仍然是运行的快照来源，但**真源改成目录**。
// 这一步（u165）只做「模版 → 目录」的初始化；读回目录、写新版本是 u166 的事。

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { dump as dumpYaml, load as loadYaml } from 'js-yaml';

import { parseStages, type FlowStage } from './flow';

/** 一份 spec 的磁盘内容（`spec.yaml` 的形状） */
export interface SpecFile {
    /** 显示名 */
    readonly name: string;
    readonly stages: readonly FlowStage[];
    /** 这份定义要附带的其他资源（相对路径 → 内容）；没有就是空 */
    readonly assets?: Readonly<Record<string, string>>;
}

/**
 * specId 的合法形状：小写字母 / 数字 / `-` / `_`，1~64 字。
 *
 * **这是一道安全边界，不是命名洁癖**（2026-12-06 review 实测踩到）：
 * specId 来自 RPC 入参（`z.string().min(1)`，无格式约束）和磁盘目录名，
 * 直接 `join()` 会让 `../../x` 逃出数据根。实测 `publishSpecVersion(home, '../../tmp/evil', ...)`
 * 算出的路径是 `<home>/../../tmp/evil/1` —— 已经在数据根外面了，只是那次撞上 /tmp 权限没写成。
 * 换成 `../../.diy2/diy2.db` 之类的名字，就是**覆盖真实文件**。
 *
 * 内置模版的 id（dev-review / dev-review-pr）正好符合这个形状。
 */
/*
 * 允许中文：specId 会变成目录名，而人很可能想叫「我的流程」。
 * 但**只允许中文 + 字母数字 + `-` `_`**，且显式排除路径分隔符与点号 ——
 * 中文本身在文件系统上完全没问题，危险的是 `/` `\` `.`（尤其 `..`）。
 */
const SPEC_ID_RE = /^[\p{Script=Han}a-zA-Z0-9][\p{Script=Han}a-zA-Z0-9_-]{0,63}$/u;

export function isSpecId(value: string): boolean {
    return SPEC_ID_RE.test(value);
}

/** 不合法就抛。写路径前的最后一道门 —— 让「算路径」本身不可能算出界外的位置 */
export function assertSpecId(value: string): string {
    if (!isSpecId(value)) {
        throw new Error(
            `specId 不合法：${JSON.stringify(value)}（只允许小写字母 / 数字 / - / _，1~64 字）`,
        );
    }
    return value;
}

/** spec 根：`<home>/flow/specs` */
export function specsRoot(home: string): string {
    return join(home, 'flow', 'specs');
}

/**
 * 某个 spec 的目录（不含版本）。
 *
 * ⚠️ 会校验 specId —— 所有拼接路径的入口都从这里走，所以校验点只需要一处。
 * 读路径也校验：不合法就当「没有这个 spec」（而不是让 `join` 算出一个界外路径去探测）。
 */
export function specDir(home: string, specId: string): string {
    return join(specsRoot(home), assertSpecId(specId));
}

/** 某个 spec 某一版的目录 */
export function specVersionDir(home: string, specId: string, version: number): string {
    return join(specDir(home, specId), String(version));
}

/**
 * 把一份 spec 渲染成 yaml。
 *
 * 字段顺序固定（name 在前、stages 在后）：给人看的文件，顺序稳定 diff 才干净。
 * 不写 `version` / `builtin` 这类**元信息** —— 版本由目录名表达，重复写在文件里会有两份真相。
 */
export function renderSpecYaml(spec: SpecFile): string {
    const body: Record<string, unknown> = { name: spec.name };
    body['stages'] = spec.stages.map((stage) => {
        /*
         * 写的是 `executor: { type, data }`（与读侧的 `stageExecutorOf` 对称）——
         * 一份定义只有一种形状，不写「同一个字段既能拼在这里也能拼在那里」的旧形状。
         * 旧形状文件照样能读（读时兼容），只是重新发布时落成新形状。
         *
         * `data.use` 只在**确实是 new** 时写：`owner` 是缺省值，写出来只是噪声 diff。
         */
        const row: Record<string, unknown> = { id: stage.id, name: stage.name };
        if (stage.executor.type === 'bot') {
            row['executor'] = {
                type: 'bot',
                data: {
                    ...(stage.executor.data.use === 'new' ? { use: 'new' } : {}),
                    instruction: stage.executor.data.instruction,
                },
            };
        } else {
            row['executor'] = { type: stage.executor.type };
        }
        return row;
    });
    return dumpYaml(body, { lineWidth: 120, noRefs: true });
}

/** 现有版本号（目录名是数字的那些），升序 */
export function listVersions(home: string, specId: string): number[] {
    // 非法 id 当作「没有任何版本」（原因同 readSpecVersionDetailed）
    if (!isSpecId(specId)) return [];
    const dir = specDir(home, specId);
    if (!existsSync(dir)) return [];
    const versions: number[] = [];
    for (const entry of readdirSync(dir)) {
        if (!/^\d+$/.test(entry)) continue;
        // 只认目录（有人可能误放个 1.bak 之类，正则已经挡掉了，这里再确认一次类型）
        try {
            if (!statSync(join(dir, entry)).isDirectory()) continue;
        } catch {
            continue;
        }
        versions.push(Number(entry));
    }
    versions.sort((a, b) => a - b);
    return versions;
}

/** 最新版本号；没有版本 = 0 */
export function latestVersion(home: string, specId: string): number {
    const versions = listVersions(home, specId);
    return versions.length === 0 ? 0 : versions[versions.length - 1]!;
}

/**
 * 写一个版本目录。
 *
 * 已存在就不覆盖：同一个版本号写两次意味着「谁搞错了号」，静默覆盖会把历史抹掉
 * —— 而历史正是这套目录结构存在的理由。返回 false 让调用方自己决定怎么办。
 */
export function writeSpecVersion(
    home: string,
    specId: string,
    version: number,
    spec: SpecFile,
): boolean {
    const dir = specVersionDir(home, specId, version);
    /*
     * 用「不带 recursive 的 mkdir」当**原子占位**，而不是 `existsSync` 再 `mkdir`。
     *
     * 原来那套是 check-then-act：两个并发发布算出同一个版本号时，两边都能通过
     * `existsSync` 检查，然后后写的那个把先写的静默覆盖掉 —— 而「不覆盖历史」
     * 正是这套目录结构存在的理由。
     *
     * `mkdir`（不带 recursive）在目录已存在时抛 EEXIST，这一步由文件系统保证原子性。
     * 父目录要先建好（recursive 建父级），所以分两步。
     */
    try {
        mkdirSync(specDir(home, specId), { recursive: true });
        mkdirSync(dir); // 原子占位：已存在 → EEXIST
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
    }
    /*
     * 写内容这一步失败就把刚建的目录收掉。
     *
     * 不收的后果很具体：留下一个**空的版本目录**，而 `latestVersion` 只数目录名 ——
     * 于是这个版本号被永久占用，之后每次发布都「+1 跳过去」，并且 `readSpecVersion`
     * 对它永远返回 undefined（目录在、文件不在）。用户看到的是「发布成功了但我改的东西没生效」。
     *
     * 用一个 try 包住全部写入（含附属资源）：任何一步失败都算这一版没成，整体回滚。
     */
    try {
        writeFileSync(join(dir, 'spec.yaml'), renderSpecYaml(spec), 'utf8');
        // 附属资源：一份 spec 可能带提示词模板 / 脚本，写在同目录下
        //（用户：「每个工作流是一个完整的目录」）
        for (const [relPath, content] of Object.entries(spec.assets ?? {})) {
            const target = join(dir, relPath);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, content, 'utf8');
        }
    } catch (error) {
        rmSync(dir, { recursive: true, force: true });
        throw error;
    }
    return true;
}

/** 初始化结果（给启动日志用：装了几份、跳过几份） */
export interface SeedResult {
    readonly seeded: string[];
    readonly skipped: string[];
}

/**
 * 把内置模版**初始化**到生产目录（幂等）。
 *
 * 判据是「这个 spec 一个版本目录都没有」——**不是**「目录不存在」：
 * 用户可能已经改过它（于是有 2/、3/），那就不该再拿模版盖回去。
 * 一个都没有 = 从没被初始化过 = 该种一份。
 *
 * 为什么不比对内容来判断「是不是原样」：内容比对要先解析 yaml、还要处理用户合法改动，
 * 而「有没有版本目录」这一个事实就够回答「要不要种」。
 */
export function seedBuiltinSpecs(
    home: string,
    builtins: Readonly<Record<string, { name: string; stages: FlowStage[] }>>,
): SeedResult {
    const seeded: string[] = [];
    const skipped: string[] = [];
    for (const [specId, spec] of Object.entries(builtins)) {
        if (listVersions(home, specId).length > 0) {
            skipped.push(specId);
            continue;
        }
        const ok = writeSpecVersion(home, specId, 1, { name: spec.name, stages: spec.stages });
        (ok ? seeded : skipped).push(specId);
    }
    return { seeded, skipped };
}

/**
 * 读某一版的定义；读不到（目录 / 文件 / 解析失败）返回 undefined。
 *
 * 为什么失败要返回 undefined 而不是抛：调用方（`specOf`）有回落链
 * （库 → 内置模版），把它变成异常会让「目录被人手改坏了」直接炸掉起 run 的路。
 * 但**解析错误要能看见**：返回 undefined 时调用方拿不到原因，所以这里额外给一个
 * `readSpecVersionDetailed` 供需要报错的场合（spec 页、诊断）用。
 */
export function readSpecVersion(home: string, specId: string, version: number): SpecFile | undefined {
    return readSpecVersionDetailed(home, specId, version).file;
}

/** 同上，但把「为什么读不到」带出来 */
export function readSpecVersionDetailed(
    home: string,
    specId: string,
    version: number,
): { file: SpecFile | undefined; reason?: string } {
    // 非法 specId 走「读不到」而不是抛：调用方（specOf）有回落链（库 → 内置模版），
    // 让一次手滑的入参把起 run 的路炸掉不值得。
    if (!isSpecId(specId)) return { file: undefined, reason: `specId 不合法：${specId}` };
    const file = join(specVersionDir(home, specId, version), 'spec.yaml');
    if (!existsSync(file)) return { file: undefined, reason: `没有这个文件：${file}` };
    let raw: unknown;
    try {
        raw = loadYaml(readFileSync(file, 'utf8'));
    } catch (error) {
        return { file: undefined, reason: `yaml 解析失败：${(error as Error).message}` };
    }
    if (raw === null || typeof raw !== 'object') return { file: undefined, reason: 'yaml 不是对象' };
    const row = raw as Record<string, unknown>;
    const name = typeof row['name'] === 'string' ? row['name'] : specId;
    const stages = parseStages(row['stages']);
    return { file: { name, stages }, ...(stages.length === 0 ? { reason: 'stages 为空' } : {}) };
}

/**
 * 发布一版：版本号 = 现有最大 + 1（**不是** db 里那个计数器）。
 *
 * 为什么不用计数器：目录可能被人删（清掉错的初版），计数器不知道；用目录里实际存在的
 * 最大号 +1，删过也不会撞号、也不会跳出一堆空洞。
 */
export function publishSpecVersion(home: string, specId: string, spec: SpecFile): number {
    const next = latestVersion(home, specId) + 1;
    if (!writeSpecVersion(home, specId, next, spec)) {
        throw new Error(`版本目录已存在，拒绝覆盖：${specVersionDir(home, specId, next)}`);
    }
    return next;
}

/** 磁盘上有哪些 spec（目录名）。用于「用户直接建了目录、还没落库」的情形 */
export function listSpecDirs(home: string): string[] {
    const root = specsRoot(home);
    if (!existsSync(root)) return [];
    const ids: string[] = [];
    for (const entry of readdirSync(root)) {
        // 跳过不合法的目录名（手工建的 `My Spec`、编辑器留下的 `.DS_Store` 之类）。
        // 不跳过的后果不是「少一个 spec」，而是**整个列表崩掉**：调用方拿到 id 就会
        // 去 `specDir()` 算路径，而那里对非法 id 是抛错。一个脏目录名能弄死一屏定义。
        if (!isSpecId(entry)) continue;
        try {
            if (statSync(join(root, entry)).isDirectory()) ids.push(entry);
        } catch {
            continue;
        }
    }
    return ids.sort();
}
