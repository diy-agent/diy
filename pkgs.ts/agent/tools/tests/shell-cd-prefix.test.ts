// tests/shell-cd-prefix.test.ts
// 🎯 `cd X && rest` 折回 cwd（2026-12-12 用户：「cwd 一样没人用，你看你自己都不用，宁可 cd …」）。
//
// 判据两条：**能折的必须折对**（语义等价：在 X 里跑 rest），**不能折的一个都不许折**
// （含 $ / 通配等要 shell 展开的目录、单独一条 cd、`;` / `||` 后面的 cd）。

import { describe, expect, it } from 'vitest';

import { foldCdPrefix } from '../src/shell/cd-prefix.js';

describe('foldCdPrefix', () => {
    it('绝对路径：目录折出来，命令只剩 rest', () => {
        expect(foldCdPrefix('cd /tmp/a && ls -la')).toEqual({ cwd: '/tmp/a', command: 'ls -la' });
    });

    it('相对路径 / `~/x` 原样折出（解析交给调用方按房间目录）', () => {
        expect(foldCdPrefix('cd sub && pwd')).toEqual({ cwd: 'sub', command: 'pwd' });
        expect(foldCdPrefix('cd ~/git/diy && git status')).toEqual({ cwd: '~/git/diy', command: 'git status' });
    });

    it('路径带空格（单 / 双引号）也认', () => {
        expect(foldCdPrefix(`cd "/Users/x/my dir" && ls`)).toEqual({ cwd: '/Users/x/my dir', command: 'ls' });
        expect(foldCdPrefix(`cd '/tmp/a b' && ls`)).toEqual({ cwd: '/tmp/a b', command: 'ls' });
    });

    it('rest 里还有 `&&` 时整段留下（只折开头那一个 cd）', () => {
        expect(foldCdPrefix('cd /tmp && a && b')).toEqual({ cwd: '/tmp', command: 'a && b' });
    });

    it('要 shell 展开的目录：一律不折（折错就换个目录跑了）', () => {
        for (const cmd of ['cd $HOME && ls', 'cd `pwd` && ls', 'cd /tmp/*/x && ls', 'cd {a,b} && ls']) {
            expect(foldCdPrefix(cmd)).toEqual({ command: cmd });
        }
    });

    it('形状不匹配：单独 cd / `;` `||` / 没有 && / 不是开头，都不折', () => {
        for (const cmd of [
            'cd /tmp',
            'cd /tmp; ls',
            'cd /tmp || ls',
            'echo hi && cd /tmp && ls',
            'ls && cd /tmp',
        ]) {
            expect(foldCdPrefix(cmd)).toEqual({ command: cmd });
        }
    });

    it('`cd -` 不折（那是「回上一个目录」，含义依赖 shell 状态）', () => {
        expect(foldCdPrefix('cd - && pwd')).toEqual({ command: 'cd - && pwd' });
    });
});
