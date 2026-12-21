// scripts/lib/migration-rehearsal.mjs —— 「改迁移先拿 prod 副本演练」的代码指纹与演练戳（脚本与护栏共用）。
//
// 为什么要有戳（2026-12-21 事故）：135-project-id-uuid 的合成单测全绿，一到 prod 真实库就撞
// UNIQUE(chat_id, url) 回滚 —— 合成 fixture 里同一房只有一种旧写法，真实库里 `/project/diy`
// 与 `/project/proj:diy` 两种写法同时存在，改写到同一个 UUID 后就撞了。
// 机制：scripts/verify-migration-prod.mts 在 prod **副本**上跑完整迁移，成功且真跑了迁移 → 写戳；
// scripts/check-migration-rehearsal.mjs 看到分支改了迁移面但戳缺失 / 过期 → 红。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export const STAMP_FILE = 'node_modules/.cache/migration-rehearsal.json';

// 迁移「代码面」：迁移目录全部 ts + 实现迁移运行器 / 自检的 entity-runtime db.ts。
// 改了任一处，之前演练的结论就不作数（戳失效 → 必须重跑）。
const MIGRATION_DIR = 'pkgs.ts/core/migration/src';
const SCHEMA_FILE = 'pkgs.ts/agent/entity-runtime/src/db.ts';

function walkTs(dir) {
    const out = [];
    if (!existsSync(dir)) return out;
    for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) out.push(...walkTs(full));
        else if (name.endsWith('.ts')) out.push(full);
    }
    return out;
}

/** 迁移面的所有文件（相对 root、排序） */
export function migrationSurfaceFiles(root) {
    const files = walkTs(path.join(root, MIGRATION_DIR)).map((full) =>
        path.relative(root, full).split(path.sep).join('/'),
    );
    if (existsSync(path.join(root, SCHEMA_FILE))) files.push(SCHEMA_FILE);
    return files.sort();
}

/** 迁移面指纹（16 位 hex）：这些文件一个字节没变，演练结论就还有效 */
export function migrationCodeFingerprint(root) {
    const hash = createHash('sha256');
    for (const rel of migrationSurfaceFiles(root)) {
        hash.update(rel);
        hash.update('\0');
        hash.update(readFileSync(path.join(root, rel)));
        hash.update('\0');
    }
    return hash.digest('hex').slice(0, 16);
}

export function stampPath(root) {
    return path.join(root, STAMP_FILE);
}

/**
 * 本分支（相对 base + 工作区，含未跟踪文件）改了哪些迁移面文件。
 * 判不了（不在 git 仓 / 没有 base）返回 null。
 */
export function changedMigrationSurface(root, base = 'origin/main') {
    const run = (args) => {
        try {
            return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        } catch {
            return null;
        }
    };
    let ref = base;
    if (run(['rev-parse', '--verify', '--quiet', base]) === null) {
        if (run(['rev-parse', '--verify', '--quiet', 'main']) === null) return null;
        ref = 'main';
    }
    // `git diff <ref>` = 工作区（含分支提交 + 未提交改动）相对 base 的差异；新迁移文件可能还没 add
    const out = run(['diff', '--name-only', ref]);
    if (out === null) return null;
    const untracked = run(['ls-files', '--others', '--exclude-standard']) ?? '';
    return [...out.split('\n'), ...untracked.split('\n')]
        .map((line) => line.trim())
        .filter(Boolean)
        .filter((rel) => rel.startsWith(`${MIGRATION_DIR}/`) || rel === SCHEMA_FILE);
}
