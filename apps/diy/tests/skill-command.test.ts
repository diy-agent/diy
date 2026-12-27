// `/skill:<名> [args]` 的解析（u16，2026-12-17 从内联展开改走挂载）。
//
// 判据：用户消息**保留原文**（不过滤 `/skill:<名>` 命令）+ 结构化 skills 字段（name/desc/path/content，
// UI 展开看）；技能正文不再拼进用户消息，而由挂载层 `skill:<名>` 随 vars 增量投递（纯 YAML 结构化值）。
// 未知技能原样发；`user-invocable: false` 给一句解释（#26）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseSkillCommand } from '../server/app';

describe('parseSkillCommand', () => {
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
        const other = join(root, '.agents', 'skills', 'other');
        mkdirSync(other, { recursive: true });
        writeFileSync(
            join(other, 'SKILL.md'),
            '---\nname: other\ndescription: 第二个技能\n---\n\n# other\n\n另一个正文。\n',
            'utf-8',
        );
        const hidden = join(root, '.agents', 'skills', 'hidden');
        mkdirSync(hidden, { recursive: true });
        writeFileSync(
            join(hidden, 'SKILL.md'),
            '---\nname: hidden\ndescription: 用户不可调\nuser-invocable: false\n---\n\n正文\n',
            'utf-8',
        );
    });
    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it('命中：text 保留原文，skills 带 name/desc/path/content（UI 展开看）', async () => {
        const raw = '/skill:demo 把这份报告跑一遍';
        const parsed = await parseSkillCommand(root, raw);
        expect(parsed.text).toBe(raw);
        expect(parsed.skills).toHaveLength(1);
        expect(parsed.skills[0]).toMatchObject({
            name: 'demo',
            desc: '演示技能',
            path: join(root, '.agents', 'skills', 'demo', 'SKILL.md'),
        });
        // content 是去 frontmatter 的正文（给 UI 信息模式看，不是拼进用户消息）
        expect(parsed.skills[0]?.content).toContain('先看 references/x.md 再动手。');
        expect(parsed.skills[0]?.content).not.toContain('description: 演示技能');
        // source 是 SKILL.md 原文（含 frontmatter；UI 编辑器模式看实际内容）
        expect(parsed.skills[0]?.source).toContain('description: 演示技能');
        expect(parsed.skills[0]?.source).toContain('先看 references/x.md 再动手。');
    });

    it('换行写多行命令：text 整段原文保留', async () => {
        const raw = '/skill:demo\n测试 skill，请输出收到即可';
        const parsed = await parseSkillCommand(root, raw);
        expect(parsed.text).toBe(raw);
        expect(parsed.skills.map((skill) => skill.name)).toEqual(['demo']);
    });

    it('只敲命令没写话：text 仍是原文，skills 仍在', async () => {
        const parsed = await parseSkillCommand(root, '/skill:demo');
        expect(parsed.text).toBe('/skill:demo');
        expect(parsed.skills.map((skill) => skill.name)).toEqual(['demo']);
    });

    it('`/skills:` 这种复数写法也认（界面上写的是单数，但别让人踩坑）', async () => {
        const parsed = await parseSkillCommand(root, '/skills:demo 干活');
        expect(parsed.text).toBe('/skills:demo 干活');
        expect(parsed.skills.map((skill) => skill.name)).toEqual(['demo']);
    });

    it('user-invocable: false：给一句解释，不挂技能', async () => {
        const parsed = await parseSkillCommand(root, '/skill:hidden 试试');
        expect(parsed.skills).toEqual([]);
        expect(parsed.text).toContain('user-invocable: false');
        expect(parsed.text).toContain('试试');
    });

    it('未知技能 / 不是命令：原样返回，不吃掉人写的话', async () => {
        const unknown = '/skill:nope 你好';
        expect(await parseSkillCommand(root, unknown)).toEqual({ text: unknown, skills: [] });
        const plain = '帮我看看 skills 这块';
        expect(await parseSkillCommand(root, plain)).toEqual({ text: plain, skills: [] });
    });

    it('正文后面也能调 skill；一条消息可有多个 `/skill:` 命令（按出现顺序）', async () => {
        const raw = '先写一点正文，再 /skill:demo 跑一遍，最后用 /skills:other 收尾';
        const parsed = await parseSkillCommand(root, raw);
        expect(parsed.text).toBe(raw);
        expect(parsed.skills.map((skill) => skill.name)).toEqual(['demo', 'other']);
        expect(parsed.skills[1]?.content).toContain('另一个正文。');
        // 同一个技能写两次只留一条引用（挂载也是幂等的）
        const duplicated = await parseSkillCommand(root, '/skill:demo /skill:demo');
        expect(duplicated.skills.map((skill) => skill.name)).toEqual(['demo']);
        // 未知命令夹在中间不挡后面的有效技能
        const mixed = await parseSkillCommand(root, '/skill:nope /skill:demo 继续');
        expect(mixed.text).toBe('/skill:nope /skill:demo 继续');
        expect(mixed.skills.map((skill) => skill.name)).toEqual(['demo']);
    });

    it('URL / 路径里紧贴字母的 `/skill:` 不算命令（边界与输入框补全一致）', async () => {
        const url = '看 https://example.com/skill:demo 这个链接';
        expect(await parseSkillCommand(root, url)).toEqual({ text: url, skills: [] });
        const relPath = '路径 foo/skill:demo 不动';
        expect(await parseSkillCommand(root, relPath)).toEqual({ text: relPath, skills: [] });
        // 空格 / 中文后的算命令
        const afterText = '你好 /skill:demo 和 你好/skill:other';
        const parsed = await parseSkillCommand(root, afterText);
        expect(parsed.text).toBe(afterText);
        expect(parsed.skills.map((skill) => skill.name)).toEqual(['demo', 'other']);
    });
});
