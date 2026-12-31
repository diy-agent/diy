// migrate.ts — 旧模型配置（数据根下散落的三个文件）→ `<数据根>/model/` 的一次性自动迁移。
//
// 口径（docs/plans/2026-12-29-model-sources.md §5）：
//   · 触发条件：旧文件至少有一个存在 **且** `<数据根>/model/` 尚不存在；
//   · 搬什么：
//       `<home>/model.yaml`              → `<home>/model/config.yaml`（原文照搬：accounts / account_id / filter / 覆盖全保留）
//       `<home>/providers.custom.yaml`   → `<home>/model/sources/custom.json`（YAML → JSON，models.dev 格式同一形状）
//       `<home>/data/models.dev.json`    → `<home>/model/sources/models.dev.json`
//       `<home>/data/models.dev.etag`    → `<home>/model/sources/models.dev.etag`
//   · 原子性：先写 `<home>/.model-migrate-*` 临时目录，再整体 rename 成 `<home>/model/`；
//   · 权限：新布局里的文件一律 0600（config.yaml 含 API key；旧文件是 0644 也不放宽），目录 0700；
//   · 原文件改名 `.bak`（已有同名 `.bak` 先删）；迁完只认新路径（本包不再读旧路径）；
//   · 幂等：`<home>/model/` 存在就直接返回 `{ migrated: false }`；没有旧文件也不建目录。

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { configPath, customSourcePath } from './paths.js';

/** 一次搬迁映射（旧 → 新），给日志 / 测试 */
export interface MigrationMove {
    readonly from: string;
    readonly to: string;
}

export interface MigrationReport {
    /** 这次真的搬了（false = 没有旧配置，或新布局已经在，什么都没动） */
    readonly migrated: boolean;
    readonly moved: readonly MigrationMove[];
    /** 改成 `.bak` 的旧文件路径 */
    readonly backups: readonly string[];
    /** 迁移中遇到的问题（不抛；新目录已建好时问题只影响被点名的那个文件） */
    readonly issues: readonly string[];
}

/** 旧布局的文件路径（dataRoot = 数据根，如 `~/.diy`） */
export function legacyModelPaths(dataRoot: string): {
    readonly config: string;
    readonly custom: string;
    readonly snapshot: string;
    readonly etag: string;
} {
    return {
        config: join(dataRoot, 'model.yaml'),
        custom: join(dataRoot, 'providers.custom.yaml'),
        snapshot: join(dataRoot, 'data', 'models.dev.json'),
        etag: join(dataRoot, 'data', 'models.dev.etag'),
    };
}

const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

/** 按 0600 写一份文件到临时目录（mode 选项也不尽可靠，写完再 chmod 一刀） */
function writePrivate(root: string, rel: string, content: string): void {
    const path = join(root, rel);
    writeFileSync(path, content, { encoding: 'utf-8', mode: PRIVATE_FILE_MODE });
    try {
        chmodSync(path, PRIVATE_FILE_MODE);
    } catch {
        /* Windows 等不支持 POSIX 权限位：忽略 */
    }
}

/**
 * 旧模型配置 → `<数据根>/model/` 一次性迁移（幂等、原子目录切换）。
 *
 * @param dataRoot 数据根（`DIY_HOME`，生产 = `~/.diy`）
 */
export function migrateModelLayout(dataRoot: string): MigrationReport {
    const legacy = legacyModelPaths(dataRoot);
    const targetDir = join(dataRoot, 'model');
    const none: MigrationReport = { migrated: false, moved: [], backups: [], issues: [] };
    // 新布局已存在 → 只认新路径，什么都不动（幂等）
    if (existsSync(targetDir)) return none;
    const legacyFiles = [legacy.config, legacy.custom, legacy.snapshot, legacy.etag].filter((path) => existsSync(path));
    if (legacyFiles.length === 0) return none;

    const issues: string[] = [];
    const moved: MigrationMove[] = [];
    const movedFrom = new Set<string>();
    const tmpDir = join(
        dataRoot,
        `.model-migrate-${String(process.pid)}-${Date.now().toString(36)}`,
    );
    const targetConfig = configPath(targetDir);
    const targetCustom = customSourcePath(targetDir);
    const targetSnapshot = join(targetDir, 'sources', 'models.dev.json');
    const targetEtag = join(targetDir, 'sources', 'models.dev.etag');

    try {
        mkdirSync(join(tmpDir, 'sources'), { recursive: true, mode: PRIVATE_DIR_MODE });

        // 1. config.yaml：原文照搬（不重新序列化 —— 注释、键序、account_id 全都原样保留）
        if (existsSync(legacy.config)) {
            writePrivate(tmpDir, 'config.yaml', readFileSync(legacy.config, 'utf8'));
            moved.push({ from: legacy.config, to: targetConfig });
            movedFrom.add(legacy.config);
        }

        // 2. providers.custom.yaml → sources/custom.json（YAML → JSON；形状本来就是 models.dev 格式）
        if (existsSync(legacy.custom)) {
            try {
                const raw: unknown = loadYaml(readFileSync(legacy.custom, 'utf8'));
                const doc = raw === null || raw === undefined ? {} : raw;
                if (typeof doc !== 'object' || Array.isArray(doc)) {
                    throw new Error('顶层必须是映射（providerId → provider 规格）');
                }
                writePrivate(tmpDir, 'sources/custom.json', `${JSON.stringify(doc, null, 2)}\n`);
                moved.push({ from: legacy.custom, to: targetCustom });
                movedFrom.add(legacy.custom);
            } catch (cause) {
                const message = cause instanceof Error ? cause.message : String(cause);
                // 坏掉的旧文件不阻塞其它文件搬迁；它留在旧位置（不删、不改名）等人修
                issues.push(`providers.custom.yaml 转换失败（未搬，留在旧位置）：${message}`);
            }
        }

        // 3. data/models.dev.json（+ etag）→ sources/models.dev.json（+ .etag）
        if (existsSync(legacy.snapshot)) {
            writePrivate(tmpDir, 'sources/models.dev.json', readFileSync(legacy.snapshot, 'utf8'));
            moved.push({ from: legacy.snapshot, to: targetSnapshot });
            movedFrom.add(legacy.snapshot);
        }
        if (existsSync(legacy.etag)) {
            writePrivate(tmpDir, 'sources/models.dev.etag', readFileSync(legacy.etag, 'utf8'));
            moved.push({ from: legacy.etag, to: targetEtag });
            movedFrom.add(legacy.etag);
        }

        // 4. 整体切换：临时目录 rename 成 <home>/model（同盘原子）
        try {
            renameSync(tmpDir, targetDir);
        } catch (cause) {
            const message = cause instanceof Error ? cause.message : String(cause);
            // 目标被别的进程抢先建好 = 当已迁移（不覆盖别人的新布局）
            try {
                rmSync(tmpDir, { recursive: true, force: true });
            } catch {
                /* 清理失败不盖住原错 */
            }
            if (existsSync(targetDir)) return none;
            return { migrated: false, moved: [], backups: [], issues: [`创建 model/ 目录失败：${message}`] };
        }

        // 5. 旧文件改名 .bak（只改搬过去的；转换失败 / 没搬的旧文件留着）
        const backups: string[] = [];
        for (const path of [legacy.config, legacy.custom, legacy.snapshot, legacy.etag]) {
            if (!movedFrom.has(path) || !existsSync(path)) continue;
            const bak = `${path}.bak`;
            try {
                if (existsSync(bak)) rmSync(bak, { force: true });
                renameSync(path, bak);
                backups.push(bak);
            } catch (cause) {
                const message = cause instanceof Error ? cause.message : String(cause);
                issues.push(`旧文件改名 .bak 失败（新布局已生效，旧文件留着无害）：${path}：${message}`);
            }
        }
        return { migrated: true, moved, backups, issues };
    } catch (cause) {
        try {
            rmSync(tmpDir, { recursive: true, force: true });
        } catch {
            /* ignore */
        }
        const message = cause instanceof Error ? cause.message : String(cause);
        return { migrated: false, moved: [], backups: [], issues: [`模型配置迁移失败：${message}`] };
    }
}
