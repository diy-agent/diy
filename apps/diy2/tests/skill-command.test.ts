// `/skill:<名> [args]` 的解析（u16，2026-12-17 从内联展开改走挂载）。
//
// 判据只看一件事：**用户消息只留人写的那句话 + 结构化 skills 字段**；技能正文不再拼进用户消息
// （由挂载层 `skill:<名>` 随 vars 增量投递，见 entity-runtime/tests/mounts.test.ts）。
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

    it('命中：text 只剩人写的话，skills 是结构化引用（不含正文）', () => {
        const parsed = parseSkillCommand(root, '/skill:demo 把这份报告跑一遍');
        expect(parsed.text).toBe('把这份报告跑一遍');
        expect(parsed.skills).toEqual([{ name: 'demo', desc: '演示技能' }]);
        // 正文不再拼进用户消息
        expect(parsed.text).not.toContain('<skill');
        expect(parsed.text).not.toContain('先看 references');
    });

    it('只敲命令没写话：text 为空串，skills 仍在', () => {
        const parsed = parseSkillCommand(root, '/skill:demo');
        expect(parsed.text).toBe('');
        expect(parsed.skills).toEqual([{ name: 'demo', desc: '演示技能' }]);
    });

    it('`/skills:` 这种复数写法也认（界面上写的是单数，但别让人踩坑）', () => {
        const parsed = parseSkillCommand(root, '/skills:demo 干活');
        expect(parsed.text).toBe('干活');
        expect(parsed.skills.map((skill) => skill.name)).toEqual(['demo']);
    });

    it('user-invocable: false：给一句解释，不挂技能', () => {
        const parsed = parseSkillCommand(root, '/skill:hidden 试试');
        expect(parsed.skills).toEqual([]);
        expect(parsed.text).toContain('user-invocable: false');
        expect(parsed.text).toContain('试试');
    });

    it('未知技能 / 不是命令：原样返回，不吃掉人写的话', () => {
        const unknown = '/skill:nope 你好';
        expect(parseSkillCommand(root, unknown)).toEqual({ text: unknown, skills: [] });
        const plain = '帮我看看 skills 这块';
        expect(parseSkillCommand(root, plain)).toEqual({ text: plain, skills: [] });
        // 前面有别的字就不算命令（避免正文里引用命令语法时被当成调用）
        const quoted = '他说 /skill:demo 很好用';
        expect(parseSkillCommand(root, quoted)).toEqual({ text: quoted, skills: [] });
    });
});
