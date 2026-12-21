// ##414：整文件写的唯一实现（core/file-write.ts）。
//
// 钉住的是**路径解析与回执**，不是"能写文件"这件事本身：
//   · 路径解析：`../` 与 symlink **一律照解**（cwd 越界护栏已按用户要求移除，不拦）
//   · 上限 / 空路径 / 目录仍**抛** FileWriteError（catch-and-return 会被画成 ✓，##353）
//   · BOM 保留、行尾原样（模型看不见 BOM / CR，不该被一次覆盖悄悄改掉）
//   · diff 摘要的计数是真值（`+N/-M` 直接进审计与模型回执）
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    DIFF_MAX_BEFORE_BYTES,
    FileWriteError,
    WRITE_MAX_BYTES,
    formatWriteResult,
    resolveWritePath,
    unifiedDiff,
    writeFileWhole,
} from '../src/file-write.js';

let root = '';
let outside = '';

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'write-root-'));
    outside = mkdtempSync(join(tmpdir(), 'write-outside-'));
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
});

const codeOf = (fn: () => unknown): string => {
    try {
        fn();
    } catch (e) {
        expect(e).toBeInstanceOf(FileWriteError);
        return (e as FileWriteError).code;
    }
    throw new Error('期望抛错，但没有抛');
};

describe('路径解析（cwd 越界护栏已移除：不拦）', () => {
    it('`../` 不拦：照解成 cwd 外的真实路径', () => {
        expect(resolveWritePath(root, '../escape.txt')).toBe(join(dirname(realpathSync(root)), 'escape.txt'));
    });

    it('symlink 指向 cwd 外：不拦，返回软链解析后的真实路径', () => {
        try {
            symlinkSync(outside, join(root, 'link'));
        } catch {
            return; // Windows 无权限建软链（少见）：跳过，别把环境问题当断言失败
        }
        expect(resolveWritePath(root, 'link/x.txt')).toBe(join(realpathSync(outside), 'x.txt'));
    });

    it('`..notes.md` 是合法文件名，不是越界（##266 review1）', () => {
        expect(resolveWritePath(root, '..notes.md')).toBe(join(realpathSync(root), '..notes.md'));
        const r = writeFileWhole(root, '..notes.md', 'x\n', {
            maxBytes: WRITE_MAX_BYTES,
            diffMaxBeforeBytes: DIFF_MAX_BEFORE_BYTES,
        });
        expect(readFileSync(join(root, '..notes.md'), 'utf-8')).toBe('x\n');
        expect(r.isNew).toBe(true);
    });

    it('解析不了的路径（symlink 环）→ fail-closed 报 fs/path-escape', () => {
        try {
            symlinkSync('loop', join(root, 'loop'));
        } catch {
            return; // Windows 无权限建软链（EPERM）：跳过，别把环境问题当断言失败
        }
        expect(codeOf(() => resolveWritePath(root, 'loop/x.txt'))).toBe('fs/path-escape');
    });

    it('cwd 内的普通相对路径照常解析', () => {
        // macOS 的 /var 是 /private/var 的 symlink —— 解析结果是 realpath，比较也用 realpath
        expect(resolveWritePath(root, 'a/b.txt')).toBe(join(realpathSync(root), 'a/b.txt'));
    });
});

describe('writeFileWhole', () => {
    it('新文件：自动建父目录，+N/-0，diff 是新文件头', () => {
        const r = writeFileWhole(root, 'deep/dir/new.txt', 'x\ny\nz\n', {
            maxBytes: WRITE_MAX_BYTES,
            diffMaxBeforeBytes: DIFF_MAX_BEFORE_BYTES,
        });
        expect(r.isNew).toBe(true);
        expect(r.added).toBe(3);
        expect(r.removed).toBe(0);
        expect(readFileSync(join(root, 'deep/dir/new.txt'), 'utf-8')).toBe('x\ny\nz\n');
        expect(r.diff).toContain('+++ b/deep/dir/new.txt');
        expect(r.diff).toContain('@@ -0,0 +1,3 @@');
    });

    it('覆盖：diff 摘要形如 +3/-1，回执带 +N/-M', () => {
        writeFileSync(join(root, 'f.txt'), 'a\nb\n');
        const r = writeFileWhole(root, 'f.txt', 'a\nB\nc\nd\n', {
            maxBytes: WRITE_MAX_BYTES,
            diffMaxBeforeBytes: DIFF_MAX_BEFORE_BYTES,
        });
        expect(r.isNew).toBe(false);
        expect(r.added).toBe(3);
        expect(r.removed).toBe(1);
        // 回执带「相对 → 绝对」（## E2）：只写 `写入 f.txt` 看不出解析到主仓还是 worktree
        expect(formatWriteResult(r)).toMatch(/写入 f\.txt → \/\S+（\+3\/-1 行/);
        expect(r.diff).toContain('-b');
        expect(r.diff).toContain('+B');
    });

    it('回执带解析后的绝对路径（## E2：相对回显看不出写到哪个仓）', () => {
        const r = writeFileWhole(root, 'where.txt', 'x\n', {
            maxBytes: WRITE_MAX_BYTES,
            diffMaxBeforeBytes: DIFF_MAX_BEFORE_BYTES,
        });
        // absPath 一定是绝对的，且落在 realpath 后的 cwd 下（macOS tmpdir 有 /var → /private/var）
        expect(r.absPath.startsWith('/')).toBe(true);
        expect(r.absPath).toBe(realpathSync(join(root, 'where.txt')));
        const text = formatWriteResult(r);
        expect(text).toContain(`写入 where.txt → ${r.absPath}`);
        // 传绝对路径时不重复回显（`path === absPath` ⇒ 只写一遍）
        const abs = writeFileWhole(root, r.absPath, 'y\n', {
            maxBytes: WRITE_MAX_BYTES,
            diffMaxBeforeBytes: DIFF_MAX_BEFORE_BYTES,
        });
        expect(abs.path).toBe(abs.absPath);
        expect(formatWriteResult(abs)).toContain(`写入 ${abs.absPath}（`);
        expect(formatWriteResult(abs)).not.toContain('→');
    });

    it('内容超上限 → fs/content-too-large，文案含实际字节与上限', () => {
        const big = 'a'.repeat(WRITE_MAX_BYTES + 1);
        try {
            writeFileWhole(root, 'big.txt', big, {
                maxBytes: WRITE_MAX_BYTES,
                diffMaxBeforeBytes: DIFF_MAX_BEFORE_BYTES,
            });
            throw new Error('期望抛错');
        } catch (e) {
            expect(e).toBeInstanceOf(FileWriteError);
            expect((e as FileWriteError).code).toBe('fs/content-too-large');
            expect((e as Error).message).toContain(String(WRITE_MAX_BYTES + 1));
            expect((e as Error).message).toContain(String(WRITE_MAX_BYTES));
        }
    });

    it('目标是目录 → fs/is-directory', () => {
        mkdirSync(join(root, 'dir'));
        expect(
            codeOf(() =>
                writeFileWhole(root, 'dir', 'x', {
                    maxBytes: WRITE_MAX_BYTES,
                    diffMaxBeforeBytes: DIFF_MAX_BEFORE_BYTES,
                }),
            ),
        ).toBe('fs/is-directory');
        expect(
            codeOf(() =>
                writeFileWhole(root, '.', 'x', {
                    maxBytes: WRITE_MAX_BYTES,
                    diffMaxBeforeBytes: DIFF_MAX_BEFORE_BYTES,
                }),
            ),
        ).toBe('fs/is-directory');
    });

    it('原文件有 BOM、新内容没有 → 保留 BOM', () => {
        writeFileSync(join(root, 'bom.txt'), '\uFEFFold\n');
        const r = writeFileWhole(root, 'bom.txt', 'new\n', {
            maxBytes: WRITE_MAX_BYTES,
            diffMaxBeforeBytes: DIFF_MAX_BEFORE_BYTES,
        });
        expect(r.bomKept).toBe(true);
        expect(readFileSync(join(root, 'bom.txt'), 'utf-8')).toBe('\uFEFFnew\n');
    });

    it('原文件没有 BOM、content 自带 → 剥掉（不新增 BOM）', () => {
        writeFileSync(join(root, 'plain.txt'), 'old\n');
        const r = writeFileWhole(root, 'plain.txt', '\uFEFFnew\n', {
            maxBytes: WRITE_MAX_BYTES,
            diffMaxBeforeBytes: DIFF_MAX_BEFORE_BYTES,
        });
        expect(r.bomStripped).toBe(true);
        expect(r.bomKept).toBe(false);
        expect(readFileSync(join(root, 'plain.txt'), 'utf-8')).toBe('new\n');
    });

    it('原文件超 diff 上限：不读不算 diff，回执说明「diff 略」，isNew 仍真实', () => {
        writeFileSync(join(root, 'big.log'), 'a\nb\nc\n');
        const r = writeFileWhole(root, 'big.log', 'a\nb\nc\nd\n', { maxBytes: WRITE_MAX_BYTES, diffMaxBeforeBytes: 4 });
        expect(r.diffSkipped).toBe(true);
        expect(r.isNew).toBe(false);
        expect(r.added).toBeNull();
        expect(r.removed).toBeNull();
        expect(r.diff).toBe('');
        expect(formatWriteResult(r)).toContain('diff 略');
        expect(formatWriteResult(r)).toContain('+?/-?');
        expect(readFileSync(join(root, 'big.log'), 'utf-8')).toBe('a\nb\nc\nd\n');
    });

    it('行尾原样：CRLF 不被转成 LF，LF 也不被转成 CRLF', () => {
        const r = writeFileWhole(root, 'crlf.txt', 'a\r\nb\r\n', {
            maxBytes: WRITE_MAX_BYTES,
            diffMaxBeforeBytes: DIFF_MAX_BEFORE_BYTES,
        });
        expect(r.isNew).toBe(true);
        expect(readFileSync(join(root, 'crlf.txt'), 'utf-8')).toBe('a\r\nb\r\n');
    });
});

describe('unifiedDiff', () => {
    it('新文件只列前 N 行 + 省略标记，added 仍是真值', () => {
        const content = Array.from({ length: 200 }, (_, i) => `line${i}`).join('\n') + '\n';
        const d = unifiedDiff(null, content, { path: 'x.txt', maxNewFileLines: 20 });
        expect(d.added).toBe(200);
        expect(d.truncated).toBe(true);
        expect(d.text).toContain('+line0');
        expect(d.text).toContain('[省略 180 行（新文件共 200 行）]');
    });

    it('未变化 → 空 diff', () => {
        const d = unifiedDiff('a\nb\n', 'a\nb\n');
        expect(d).toMatchObject({ added: 0, removed: 0, text: '', truncated: false });
    });

    it('大改动超 100 行 → 头尾截断 + 省略标记', () => {
        const before = Array.from({ length: 300 }, (_, i) => `old${i}`).join('\n');
        const after = Array.from({ length: 300 }, (_, i) => `new${i}`).join('\n');
        const d = unifiedDiff(before, after, { path: 'big.txt' });
        expect(d.added).toBe(300);
        expect(d.removed).toBe(300);
        expect(d.truncated).toBe(true);
        expect(d.text).toMatch(/\.\.\. 省略 \d+ 行 \.\.\./);
    });
});
