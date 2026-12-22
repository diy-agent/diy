// docs CLI（`diy2 docs list|add|remove`，2026-12-22 批 10）：读写 `<项目目录>/.diy/mounts.yaml`。
//
// 两层：handlers 直接验行为（默认只挂 docs / 加删 / 默认删不掉），CLI 验命令树与参数形状。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import '@diy-agent/rpc';
import { CliApp } from '@diy-agent/rpc/cli';

import { homedir } from 'node:os';
import { docMountsConfigPath, resolveDocMountPath } from '@diy-agent/entity-runtime';

import { docsApi, docsHandlers } from '../src/cli/docs';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'diy2-docs-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function seed(root: string, rel: string, body: string): void {
    const full = join(root, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body);
}

function fixture(): string {
    const project = tmp();
    seed(project, 'docs/testing.md', '# 测试\n');
    seed(project, 'docs/plans/a.md', '# 设计稿\n');
    seed(project, '.diy/knowledge/rule/rule.md', '# 规则\n');
    return project;
}

describe('docs handlers（项目文档挂载）', () => {
    it('默认只挂 docs（isDefault），不写配置文件', () => {
        const project = fixture();
        const { docs } = docsHandlers({ projectDir: project });
        const { mounts } = docs.list();
        expect(mounts).toHaveLength(1);
        expect(mounts[0]).toMatchObject({ path: 'docs', isDefault: true, exists: true, files: 2 });
        expect(existsSync(join(project, '.diy', 'mounts.yaml'))).toBe(false);
    });

    it('add：写进 .diy/mounts.yaml，列表多一根；重复加 → added=false', () => {
        const project = fixture();
        const { docs } = docsHandlers({ projectDir: project });
        const first = docs.add({ input: { path: '.diy/knowledge' } });
        expect(first.added).toBe(true);
        expect(first.mounts.map((mount) => mount.path)).toEqual(['docs', '.diy/knowledge']);
        expect(first.mounts[1]).toMatchObject({ isDefault: false, exists: true, files: 1 });
        expect(readFileSync(join(project, '.diy', 'mounts.yaml'), 'utf-8')).toContain('.diy/knowledge');

        const again = docs.add({ input: { path: '.diy/knowledge' } });
        expect(again.added).toBe(false);
        // 默认 docs 不写进配置（加了也当没加）
        expect(docs.add({ input: { path: 'docs' } }).added).toBe(false);
    });

    it('remove：删自定义挂载；默认 docs 删不掉', () => {
        const project = fixture();
        const { docs } = docsHandlers({ projectDir: project });
        docs.add({ input: { path: '.diy/knowledge' } });
        const removed = docs.remove({ input: { path: '.diy/knowledge' } });
        expect(removed.removed).toBe(true);
        expect(removed.mounts.map((mount) => mount.path)).toEqual(['docs']);
        expect(docs.remove({ input: { path: 'docs' } }).removed).toBe(false);
        expect(docs.remove({ input: { path: 'nope' } }).removed).toBe(false);
    });

    it('项目目录写成 ~/x（未展开）时按家目录展开（不能落到相对 cwd 的 ~/ 目录）', () => {
        expect(docMountsConfigPath('~/git/diy')).toBe(join(homedir(), 'git/diy', '.diy', 'mounts.yaml'));
        expect(resolveDocMountPath('~/git/diy', 'docs')).toBe(join(homedir(), 'git/diy', 'docs'));
    });

    it('CLI：diy2 docs list / add / remove 命令树在域层下，缺参数 → 退出码 2', async () => {
        const project = fixture();
        const cli = CliApp.inProcess({
            name: 'diy2',
            version: '0.0.1',
            scopes: [{ prefix: 'diy2', api: docsApi, handlers: docsHandlers({ projectDir: project }) }],
            cliRootPath: ['!docs'],
            globalOptions: z.object({
                json: z.boolean().default(false).cliOption({ short: 'j', desc: '以 JSON 输出' }),
            }),
        });

        const listed = await cli.run(['docs', 'list', '-j']);
        expect(listed.code).toBe(0);
        expect(JSON.parse(listed.out.join('\n'))).toMatchObject({ ok: true, data: { mounts: [{ path: 'docs' }] } });

        const added = await cli.run(['docs', 'add', '.diy/knowledge', '-j']);
        expect(added.code).toBe(0);
        expect(JSON.parse(added.out.join('\n'))).toMatchObject({ ok: true, data: { added: true } });

        const missing = await cli.run(['docs', 'add']);
        expect(missing.code).toBe(2);
    });
});
