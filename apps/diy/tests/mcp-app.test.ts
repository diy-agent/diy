// mcp-app.test.ts —— mcp.json 里的 server 连不上 / 启动失败不阻断 diy app 启动。

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { resolveConfig } from '@diy-agent/diy-runtime';

import { createDiyApp } from '../server/app';

const moduleDir = join(import.meta.dirname, '..');
const tempDirs: string[] = [];

afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('MCP 配置失败不阻断主流程', () => {
    it('mcp.json 里配了不存在的 server 命令：应用照常启动并可应答', async () => {
        const home = mkdtempSync(join(tmpdir(), 'diy-mcp-app-'));
        tempDirs.push(home);
        writeFileSync(
            join(home, 'mcp.json'),
            JSON.stringify({
                mcpServers: {
                    broken: { command: 'diy-no-such-mcp-command-xyz' },
                },
            }),
        );

        const startedAt = Date.now();
        const app = await createDiyApp({
            config: await resolveConfig({ moduleDir, mode: 'development', overrides: { home } }),
            webDir: null,
        });
        try {
            expect(Date.now() - startedAt).toBeLessThan(5_000);
            expect(app.info().home).toBe(home);
        } finally {
            app.close();
        }
    });
});
