// migrate.test.ts —— 旧模型配置（数据根下散落的三个文件）→ `<数据根>/model/` 一次性自动迁移
// （docs/plans/2026-12-29-model-sources.md §5）。
//
// 锁住的口径：
//   · 触发条件：旧文件至少一个在 **且** `<home>/model/` 尚不存在；
//   · config.yaml 原文照搬（注释 / account_id / 键序全保留）、custom YAML→JSON、快照 + etag 搬过去；
//   · 旧文件改名 .bak；幂等；旧目录已在 / 没有旧文件 → 什么都不动。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listSources, loadCatalog, migrateModelLayout } from '../src/index.js';

function makeDataRoot(): string {
    return mkdtempSync(join(tmpdir(), 'model-catalog-migrate-'));
}

const LEGACY_CONFIG = `# 注释要原样保留
defaultModel: main@acme/small-1
stdProviders:
  acme:
    accounts:
      - type: apiKey
        name: main
        account_id: ma_0123456789abcdef01234567
        data:
          value: sk-legacy-SECRET
    filter:
      exclude: [legacy-1]
`;

const LEGACY_CUSTOM = `goat:
  id: goat
  npm: '@ai-sdk/openai-compatible'
  api: https://goat.example/v1
  models:
    m1:
      id: m1
      name: Goat One
      limit:
        context: 1000
`;

const LEGACY_SNAPSHOT = {
    acme: {
        id: 'acme',
        name: 'Acme',
        npm: '@ai-sdk/openai-compatible',
        api: 'https://acme.example/v1',
        models: { 'small-1': { id: 'small-1', name: 'Small 1', limit: { context: 1000 } } },
    },
};

describe('migrateModelLayout', () => {
    it('旧三文件 + etag → model/ 新布局：config 原文照搬、custom 转 JSON、快照 + etag 搬过去、旧文件 .bak', () => {
        const root = makeDataRoot();
        writeFileSync(join(root, 'model.yaml'), LEGACY_CONFIG, 'utf-8');
        writeFileSync(join(root, 'providers.custom.yaml'), LEGACY_CUSTOM, 'utf-8');
        mkdirSync(join(root, 'data'), { recursive: true });
        writeFileSync(join(root, 'data', 'models.dev.json'), JSON.stringify(LEGACY_SNAPSHOT), 'utf-8');
        writeFileSync(join(root, 'data', 'models.dev.etag'), '"etag-1"', 'utf-8');

        const report = migrateModelLayout(root);
        expect(report.migrated).toBe(true);
        expect(report.issues).toEqual([]);

        const modelDir = join(root, 'model');
        expect(existsSync(modelDir)).toBe(true);
        // config.yaml 原文照搬（注释 / account_id 都在）
        expect(readFileSync(join(modelDir, 'config.yaml'), 'utf-8')).toBe(LEGACY_CONFIG);
        // custom YAML → JSON（models.dev 同一形状）
        const custom = JSON.parse(readFileSync(join(modelDir, 'sources', 'custom.json'), 'utf-8')) as Record<string, any>;
        expect(custom['goat']).toMatchObject({
            id: 'goat',
            api: 'https://goat.example/v1',
            models: { m1: { name: 'Goat One', limit: { context: 1000 } } },
        });
        expect(JSON.parse(readFileSync(join(modelDir, 'sources', 'models.dev.json'), 'utf-8'))).toEqual(LEGACY_SNAPSHOT);
        expect(readFileSync(join(modelDir, 'sources', 'models.dev.etag'), 'utf-8')).toBe('"etag-1"');

        // 旧文件改名 .bak（不再留在原名上）
        expect(existsSync(join(root, 'model.yaml'))).toBe(false);
        expect(readFileSync(join(root, 'model.yaml.bak'), 'utf-8')).toBe(LEGACY_CONFIG);
        expect(readFileSync(join(root, 'providers.custom.yaml.bak'), 'utf-8')).toBe(LEGACY_CUSTOM);
        expect(existsSync(join(root, 'data', 'models.dev.json'))).toBe(false);
        expect(existsSync(join(root, 'data', 'models.dev.json.bak'))).toBe(true);
        expect(existsSync(join(root, 'data', 'models.dev.etag.bak'))).toBe(true);
        expect(report.backups).toHaveLength(4);
    });

    it.skipIf(process.platform === 'win32')('迁过来的 config.yaml / sources 文件是 0600（旧文件 0644 不放宽）', () => {
        const root = makeDataRoot();
        writeFileSync(join(root, 'model.yaml'), LEGACY_CONFIG, 'utf-8');
        writeFileSync(join(root, 'providers.custom.yaml'), LEGACY_CUSTOM, 'utf-8');
        migrateModelLayout(root);
        const modelDir = join(root, 'model');
        expect(statSync(join(modelDir, 'config.yaml')).mode & 0o777).toBe(0o600);
        expect(statSync(join(modelDir, 'sources', 'custom.json')).mode & 0o777).toBe(0o600);
    });

    it('迁完目录立刻能读：目录 / 来源状态都来自新布局', () => {
        const root = makeDataRoot();
        writeFileSync(join(root, 'model.yaml'), LEGACY_CONFIG, 'utf-8');
        writeFileSync(join(root, 'providers.custom.yaml'), LEGACY_CUSTOM, 'utf-8');
        mkdirSync(join(root, 'data'), { recursive: true });
        writeFileSync(join(root, 'data', 'models.dev.json'), JSON.stringify(LEGACY_SNAPSHOT), 'utf-8');

        migrateModelLayout(root);

        const modelDir = join(root, 'model');
        const entries = loadCatalog(modelDir);
        expect(entries.map((entry) => entry.modelId)).toEqual(['small-1']);
        const sources = listSources(modelDir, { env: {} });
        expect(sources.find((s) => s.id === 'custom')?.providerCount).toBe(1);
    });

    it('幂等：第二次调用什么都不做（model/ 已存在 ⇒ migrated false）', () => {
        const root = makeDataRoot();
        writeFileSync(join(root, 'model.yaml'), LEGACY_CONFIG, 'utf-8');
        expect(migrateModelLayout(root).migrated).toBe(true);
        const again = migrateModelLayout(root);
        expect(again).toEqual({ migrated: false, moved: [], backups: [], issues: [] });
        expect(readFileSync(join(root, 'model', 'config.yaml'), 'utf-8')).toBe(LEGACY_CONFIG);
    });

    it('没有旧文件 ⇒ 什么都不做（不建 model/）', () => {
        const root = makeDataRoot();
        const report = migrateModelLayout(root);
        expect(report).toEqual({ migrated: false, moved: [], backups: [], issues: [] });
        expect(existsSync(join(root, 'model'))).toBe(false);
    });

    it('model/ 已存在时即便旧文件还在也不动（只认新路径）', () => {
        const root = makeDataRoot();
        writeFileSync(join(root, 'model.yaml'), LEGACY_CONFIG, 'utf-8');
        mkdirSync(join(root, 'model'), { recursive: true });
        writeFileSync(join(root, 'model', 'config.yaml'), 'defaultModel: keep\n', 'utf-8');

        const report = migrateModelLayout(root);
        expect(report.migrated).toBe(false);
        expect(readFileSync(join(root, 'model', 'config.yaml'), 'utf-8')).toBe('defaultModel: keep\n');
        expect(existsSync(join(root, 'model.yaml'))).toBe(true); // 旧文件原样留着
    });

    it('已有同名 .bak ⇒ 先删再改名（不指定 force）', () => {
        const root = makeDataRoot();
        writeFileSync(join(root, 'model.yaml'), LEGACY_CONFIG, 'utf-8');
        writeFileSync(join(root, 'model.yaml.bak'), 'old-backup', 'utf-8');
        migrateModelLayout(root);
        expect(readFileSync(join(root, 'model.yaml.bak'), 'utf-8')).toBe(LEGACY_CONFIG);
    });

    it('providers.custom.yaml 坏掉（顶层是数组）⇒ 记 issue、不搬也不改名，其它文件照常搬', () => {
        const root = makeDataRoot();
        writeFileSync(join(root, 'model.yaml'), LEGACY_CONFIG, 'utf-8');
        writeFileSync(join(root, 'providers.custom.yaml'), '- 数组\n- 不是映射\n', 'utf-8');

        const report = migrateModelLayout(root);
        expect(report.migrated).toBe(true);
        expect(report.issues).toHaveLength(1);
        expect(report.issues[0]).toContain('providers.custom.yaml');
        // 新目录有 config.yaml；custom.json 不存在；坏文件留在旧位置
        expect(existsSync(join(root, 'model', 'config.yaml'))).toBe(true);
        expect(existsSync(join(root, 'model', 'sources', 'custom.json'))).toBe(false);
        expect(existsSync(join(root, 'providers.custom.yaml'))).toBe(true);
        expect(existsSync(join(root, 'model.yaml'))).toBe(false);
        expect(existsSync(join(root, 'model.yaml.bak'))).toBe(true);
    });

    it('只有 data/models.dev.json（没有 model.yaml）也能迁：建出 model/ 并搬快照', () => {
        const root = makeDataRoot();
        mkdirSync(join(root, 'data'), { recursive: true });
        writeFileSync(join(root, 'data', 'models.dev.json'), JSON.stringify(LEGACY_SNAPSHOT), 'utf-8');

        const report = migrateModelLayout(root);
        expect(report.migrated).toBe(true);
        expect(existsSync(join(root, 'model', 'sources', 'models.dev.json'))).toBe(true);
        expect(existsSync(join(root, 'model', 'config.yaml'))).toBe(false);
    });
});
