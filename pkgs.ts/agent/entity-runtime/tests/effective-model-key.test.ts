// effective-model-key.test.ts —— 「这次真正用的是哪个模型」。
//
// 为什么钉：四时刻日志里 `modelKey` 记的是房间里写的那个键，而房间常常没写（空串 = 用数据根的
// `defaultModel`）。空串进日志 ⇒ 排障时对不上「到底哪个模型慢」（2026-11-30 实测）。
// 这条只做解析，不建实例、不抛。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { effectiveModelKeyOf } from '@diy-agent/model-runtime';

const dirs: string[] = [];
function homeWith(modelYaml: string | null): NodeJS.ProcessEnv {
    const dir = mkdtempSync(join(tmpdir(), 'eff-model-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'sources'), { recursive: true });
    if (modelYaml !== null) writeFileSync(join(dir, 'config.yaml'), modelYaml, 'utf8');
    return { DIY_MODEL_CONFIG: join(dir, 'config.yaml') };
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('effectiveModelKeyOf', () => {
    it('房间写了 key ⇒ 原样返回（不查配置）', async () => {
        expect(effectiveModelKeyOf('acc@prov/model', homeWith(null))).toBe('acc@prov/model');
    });

    it('空 key ⇒ 解析成数据根的 defaultModel', async () => {
        const env = homeWith('defaultModel: acc@prov/model\n');
        expect(effectiveModelKeyOf('', env)).toBe('acc@prov/model');
        expect(effectiveModelKeyOf('   ', env)).toBe('acc@prov/model');
    });

    it('解析不出来时不抛、原样返回（日志里宁可空，也不要让记录动作把请求带崩）', async () => {
        expect(effectiveModelKeyOf('', homeWith(null))).toBe('');
    });
});
