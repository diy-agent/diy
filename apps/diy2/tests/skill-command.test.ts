// `/skill:<名> [args]` 的展开（2026-12-12）。
//
// 判据只看一件事：**人敲的那一串命令，到模型眼前时已经是技能全文 + 人写的那句话**。
// 三家参考实现（pi `/skill:name args`、opencode prompt.skills、dsh `/name`）同一口径：
// 注入的是全文块，不是「一个路径，模型自己去读」。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { expandSkillCommand } from '../server/app';

describe('expandSkillCommand', () => {
    let root: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'skill-cmd-'));
        const dir = join(root, '.agents', 'skills', 'demo');
        mkdirSync(dir, { recursive: true });
        writeFileSync(
            join(dir, 'SKILL.md'),
            '---\nname: demo\ndescription: 演示技能\n---\n\n# demo\n\n先看 references/x.md 再动手。\n',
            'utf-8',
        );
    });
    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it('命中：包成 <skill name location> 块，正文去掉 frontmatter，参数接在块后面', async () => {
        const out = await expandSkillCommand(root, '/skill:demo 把这份报告跑一遍');
        expect(out).toContain('<skill name="demo" location=');
        // 正文在，yaml 头不在
        expect(out).toContain('先看 references/x.md 再动手。');
        expect(out).not.toContain('description: 演示技能');
        // 相对资源的基准目录要说清（模型要靠它解析 scripts/ references/）
        expect(out).toContain('相对这个技能目录');
        // 人写的那句话仍然在（顺序：技能在前，话在后 —— 模型最后读到的是要做的事）
        expect(out.trimEnd().endsWith('把这份报告跑一遍')).toBe(true);
    });

    it('不写参数也能用（块就是全部）', async () => {
        const out = await expandSkillCommand(root, '/skill:demo');
        expect(out).toContain('<skill name="demo"');
        expect(out.trimEnd().endsWith('</skill>')).toBe(true);
    });

    it('`/skills:` 这种复数写法也认（界面上写的是单数，但别让人踩坑）', async () => {
        expect(await expandSkillCommand(root, '/skills:demo 干活')).toContain('<skill name="demo"');
    });

    it('未知技能 / 不是命令：原样返回，不吃掉人写的话', async () => {
        const unknown = '/skill:nope 你好';
        expect(await expandSkillCommand(root, unknown)).toBe(unknown);
        const plain = '帮我看看 skills 这块';
        expect(await expandSkillCommand(root, plain)).toBe(plain);
        // 前面有别的字就不算命令（避免正文里引用命令语法时被当成调用）
        const quoted = '他说 /skill:demo 很好用';
        expect(await expandSkillCommand(root, quoted)).toBe(quoted);
    });
});
