// scripts/gen-diy-icons.mjs — 生成 diy 壳的应用图标（pkgs.ts/app/diy/res/{icon.png,icon.icns,icon.ico}）。
//
// 图案从旧 apps/diy-app/scripts/gen-icon.py（96c60ae74^，随 diy1 删掉）恢复：
// 深色圆心 + 蓝色圆环（diy 的几何环标）。
//
// 只靠 Node 内建（zlib）+ macOS 自带 sips / iconutil（.icns 只在 mac 上出）；
// .ico 是手写的 ICO 容器（PNG-in-ICO，Vista+ 支持；Windows 资源管理器 / electron-builder 都认）。
//
// 用法：node scripts/gen-diy-icons.mjs   （产物入库，CI 不用再生成）
//       node scripts/gen-diy-icons.mjs --check   （核对产物在且是最新的）

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RES_DIR = join(REPO_ROOT, 'pkgs.ts', 'app', 'diy', 'res');

const RING = [122, 162, 247, 255];
const CORE = [30, 30, 46, 255];
const CLEAR = [0, 0, 0, 0];

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), 8 + data.length);
    return out;
}

/** 生成 size×size 的 RGBA PNG（环标） */
export function ringPng(size) {
    const cx = size / 2;
    const cy = size / 2;
    const r = size / 2 - size * (20 / 256);
    const ir = size / 6;
    const raw = Buffer.alloc((size * 4 + 1) * size);
    let p = 0;
    for (let y = 0; y < size; y++) {
        raw[p++] = 0; // filter: none
        for (let x = 0; x < size; x++) {
            const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
            const c = d > ir && d < r ? RING : d <= ir ? CORE : CLEAR;
            raw[p++] = c[0];
            raw[p++] = c[1];
            raw[p++] = c[2];
            raw[p++] = c[3];
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // color type RGBA
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(raw, { level: 9 })),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

/** PNG-in-ICO：同一份 PNG 按条目录入（Windows 对 16/48/256 等尺寸取最合适的） */
export function icoOf(entries) {
    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(entries.length, 4);
    let offset = 6 + 16 * entries.length;
    const dir = [];
    for (const { size, png } of entries) {
        const e = Buffer.alloc(16);
        e[0] = size >= 256 ? 0 : size; // 0 表示 256
        e[1] = size >= 256 ? 0 : size;
        e[2] = 0; // 调色板
        e[3] = 0;
        e.writeUInt16LE(1, 4); // planes
        e.writeUInt16LE(32, 6); // bpp
        e.writeUInt32LE(png.length, 8);
        e.writeUInt32LE(offset, 12);
        offset += png.length;
        dir.push(e);
    }
    return Buffer.concat([header, ...dir, ...entries.map((x) => x.png)]);
}

function iconutil(args) {
    execFileSync('iconutil', args, { stdio: 'inherit' });
}

function buildIcns() {
    const tmp = mkdtempSync(join(tmpdir(), 'diy-icon-'));
    try {
        const iconset = join(tmp, 'diy.iconset');
        mkdirSync(iconset, { recursive: true });
        for (const [name, size] of [
            ['icon_16x16.png', 16],
            ['icon_16x16@2x.png', 32],
            ['icon_32x32.png', 32],
            ['icon_32x32@2x.png', 64],
            ['icon_128x128.png', 128],
            ['icon_128x128@2x.png', 256],
            ['icon_256x256.png', 256],
            ['icon_256x256@2x.png', 512],
            ['icon_512x512.png', 512],
            ['icon_512x512@2x.png', 1024],
        ]) {
            writeFileSync(join(iconset, name), ringPng(size));
        }
        const out = join(tmp, 'icon.icns');
        iconutil(['-c', 'icns', iconset, '-o', out]);
        return readFileSync(out);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}

function main() {
    const check = process.argv.includes('--check');
    const files = {
        'icon.png': ringPng(1024),
        'icon.ico': icoOf([16, 32, 48, 64, 128, 256].map((size) => ({ size, png: ringPng(size) }))),
    };
    if (process.platform === 'darwin') files['icon.icns'] = buildIcns();

    if (check) {
        let bad = 0;
        for (const [name, want] of Object.entries(files)) {
            const p = join(RES_DIR, name);
            if (!existsSync(p) || !readFileSync(p).equals(want)) {
                console.error(`✗ ${name} 缺失或不是最新的（跑 node scripts/gen-diy-icons.mjs 重生成）`);
                bad++;
            }
        }
        if (bad > 0) process.exit(1);
        console.log(`✓ diy 图标产物最新（${Object.keys(files).join(', ')}）`);
        return;
    }

    mkdirSync(RES_DIR, { recursive: true });
    for (const [name, buf] of Object.entries(files)) {
        writeFileSync(join(RES_DIR, name), buf);
        console.log(`✓ ${name} (${String(buf.length)} B)`);
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
