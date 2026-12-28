#!/usr/bin/env node
// scripts/gen-release-please-config.mjs — 生成 release-please 的 4 个配置文件（main 正式 / dev 预发布）
//
// 为什么脚本生成：发布包 45 个，逐个手抄 package 路径和当前版本号必漂。
// 唯一来源 = scripts/publish-targets.mjs（发布清单）+ 各包 package.json 的 version。
//
// 生成物（都提交进仓）：
//   release-please-config.json          main 分支（正式）配置
//   .release-please-manifest.json       main 分支 manifest（各包当前版本）
//   release-please-config.dev.json      dev 分支（dev 通道）：同上 + prerelease 设置
//   .release-please-manifest.dev.json   dev 分支 manifest（初值 = 当前版本；之后由 dev 分支的 Release PR 更新）
//
// 用法：node scripts/gen-release-please-config.mjs [--check]
//   --check  只校验磁盘上的 4 个文件是否与生成结果一致（不同则退出码 1）
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PUBLISH_APPS, PUBLISH_TARGETS } from './publish-targets.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = 'release-please-config.json';
const MANIFEST = '.release-please-manifest.json';
const CONFIG_DEV = 'release-please-config.dev.json';
const MANIFEST_DEV = '.release-please-manifest.dev.json';

// bootstrap-sha：release-please 只统计这个 commit 之后的提交（避免把历史提交全算进第一个 release）。
// 取 0.4.1 的 version 提交（之后合入的 UI 重设计等 feat 会被算进 0.5.0）。
// 第一次 Release PR 合并后此值会被忽略，可删。
const BOOTSTRAP_SHA = 'eaa54cc60351bc67937174bafeaa774b09a4bf8f';

// 正式 release 要先建草稿（diy-v* 草稿由 release.yml 上传 Windows 安装包后再转正，避免「latest 先指过去、资产还没传完」）。
// dev 通道是 GitHub prerelease，直接发布（不占 latest）。
const PROD_DRAFT_PATHS = ['pkgs.ts/app/diy'];

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

/** 发布包清单 → [{ dir, name, version, component }]（component = scoped 包名去掉 @scope/） */
function releasePackages() {
    const dirs = [...PUBLISH_TARGETS, ...PUBLISH_APPS];
    const seen = new Map();
    return dirs.map((dir) => {
        const pkg = readJson(path.join(ROOT, dir, 'package.json'));
        const component = pkg.name.replace(/^@[\w-]+\//, '');
        if (seen.has(component)) throw new Error(`component 重名：${component}（${seen.get(component)} 与 ${dir}）`);
        seen.set(component, dir);
        return { dir, name: pkg.name, version: pkg.version, component };
    });
}

function buildConfig({ dev }) {
    const pkgs = releasePackages();
    const packages = {};
    for (const p of pkgs) {
        const entry = { component: p.component };
        if (dev && !PROD_DRAFT_PATHS.includes(p.dir)) entry.draft = false;
        if (!dev && PROD_DRAFT_PATHS.includes(p.dir)) entry.draft = true;
        packages[p.dir] = entry;
    }
    const cfg = {
        $schema: 'https://raw.githubusercontent.com/googleapis/release-please/main/schemas/config.json',
        'release-type': 'node',
        'include-component-in-tag': true,
        'separate-pull-requests': false,
        'bootstrap-sha': BOOTSTRAP_SHA,
        packages,
        plugins: [
            { type: 'node-workspace', merge: false },
            { type: 'linked-versions', groupName: 'diy-app', components: ['diy', 'app-diy'] },
        ],
    };
    if (dev) {
        cfg.prerelease = true;
        // 注意键名是 `versioning`（不是文档散文里的 versioning-strategy —— manifest 解析读 config['versioning']）
        cfg.versioning = 'prerelease';
        cfg['prerelease-type'] = 'dev';
    }
    return cfg;
}

function buildManifest() {
    const out = {};
    for (const p of releasePackages().sort((a, b) => a.dir.localeCompare(b.dir))) out[p.dir] = p.version;
    return out;
}

const json = (o) => `${JSON.stringify(o, null, 2)}\n`;

function main() {
    const check = process.argv.includes('--check');
    const files = {
        [CONFIG]: json(buildConfig({ dev: false })),
        [MANIFEST]: json(buildManifest()),
        [CONFIG_DEV]: json(buildConfig({ dev: true })),
        [MANIFEST_DEV]: json(buildManifest()),
    };
    let stale = 0;
    for (const [name, content] of Object.entries(files)) {
        const file = path.join(ROOT, name);
        if (check) {
            const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
            if (current !== content) {
                console.error(`✗ ${name} 与发布清单/包版本不一致 —— 跑 \`node scripts/gen-release-please-config.mjs\` 重新生成`);
                stale += 1;
            }
        } else {
            writeFileSync(file, content);
            console.log(`✓ 已写 ${name}`);
        }
    }
    if (check) {
        if (stale) process.exit(1);
        console.log(`✓ release-please 配置一致（${Object.keys(files).length} 个文件）`);
    }
}

main();
