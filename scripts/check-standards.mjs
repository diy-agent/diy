#!/usr/bin/env node
// scripts/check-standards.mjs —— 规范索引自洽护栏（##52；接 ./sha.sh check all）
//
// 它**不重跑任何判据**（那十五条 guard 各管一段），只保证索引、正文、脚本三者不撒谎：
//
//   G1 表格行：`docs/standards/README.md` 的规范表每行 5 列；「判定」只许是
//      机器强判 / 棘轮存量 / 靠 review 三档之一；规范 key 唯一。
//   G2 正文真源：「正文」列 `<文件>.md#<anchor>` 的文件必须存在，且里面真有 `## <anchor>：` 标题
//      （搬家改真源之后，表里指了空锚点 = 读者点进去看不到判据）。
//   G3 检查脚本存在：「检查」列的 `scripts/xxx` 必须真的在。
//   G4 强度与检查列一致：非「靠 review」的行必须给出具体脚本（不能是 `—`，也不许指向本脚本自己 ——
//      自指 = 「我检查我自己」，等于没有检查）。
//   G5 反向：`sha.sh` 的 check 护栏区里每条 `scripts/*` 都要在表里出现一次（加了护栏没人知道 = 白加）。
//
// 为什么这条值得进 check：规范体系最典型的烂法是「表里写着、正文没有」和「脚本加了、表里没写」——
// 都是三个月后才被发现的那种坏，那时已经没人记得原意。这条护栏让两种烂法在提交时就红。
//
// 用法：
//   node scripts/check-standards.mjs              # 判（有问题 exit 1）
//   node scripts/check-standards.mjs --list       # 只列表层摘要，不判
//   node scripts/check-standards.mjs --self-test  # 判据正反例自检（护栏坏了要立刻发现）

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STANDARDS_DIR = join(ROOT, 'docs/standards');
const README = join(STANDARDS_DIR, 'README.md');
const SHA = join(ROOT, 'sha.sh');

const STRENGTHS = new Set(['机器强判', '棘轮存量', '靠 review']);
const SELF = 'scripts/check-standards.mjs';

/** 表格里的五列固定：规范 | 一句话为什么 | 正文 | 判定 | 检查 */
const COLUMNS = ['key', 'why', 'doc', 'strength', 'check'];

function stripTicks(cell) {
    return cell.replace(/`/g, '').trim();
}

/** 从 README 里抠出规范表（以 `| 规范 |` 开头的表头 + 连续 `|` 行） */
export function parseTable(text) {
    const lines = text.split('\n');
    const start = lines.findIndex((line) => /^\|\s*规范\s*\|/.test(line));
    if (start === -1) return { rows: [], error: 'README 里找不到以 `| 规范 |` 开头的表格' };
    const rows = [];
    for (let i = start + 1; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line.startsWith('|')) break;
        if (/^\|[\s:|-]+\|$/.test(line)) continue; // 分隔行
        const cells = line.split('|').slice(1, -1).map((cell) => stripTicks(cell));
        if (cells.length !== COLUMNS.length) {
            return { rows, error: `表格第 ${i + 1} 行有 ${cells.length} 列（应为 ${COLUMNS.length}）：${line}` };
        }
        rows.push(Object.fromEntries(COLUMNS.map((column, index) => [column, cells[index]])));
    }
    return { rows, error: null };
}

/** `<文件>.md#<anchor>` → { file, anchor }；不带 `#` 则 anchor 为空 */
function splitDocRef(ref) {
    const [file, anchor] = ref.split('#');
    return { file: file.trim(), anchor: (anchor ?? '').trim() };
}

/**
 * 纯判据：行 + 注入的 IO，返回 error 列表。
 * io = { readText(path): string|null, guards: string[], exists(path): boolean }
 */
export function validate(rows, io) {
    const errors = [];
    const seen = new Set();
    for (const row of rows) {
        const { key, doc, strength, check } = row;
        if (seen.has(key)) errors.push(`G1 规范 key 重复：${key}`);
        seen.add(key);
        if (!/^[a-z][a-z0-9-]*$/.test(key)) errors.push(`G1 规范 key 不合规格（小写英文 + 连字符）：${key}`);
        if (!STRENGTHS.has(strength)) errors.push(`G1 「${key}」的判定是「${strength}」，只许三档：${[...STRENGTHS].join(' / ')}`);

        // G2 正文真源：文件在 + 锚点标题在
        const { file, anchor } = splitDocRef(doc);
        const docPath = join(STANDARDS_DIR, file);
        const docText = io.readText(docPath);
        if (docText === null) {
            errors.push(`G2 「${key}」的正文不存在：docs/standards/${file}`);
        } else if (anchor !== '') {
            const heading = new RegExp(`^##\\s+${anchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[：:]`, 'm');
            if (!heading.test(docText)) errors.push(`G2 「${key}」的正文锚点不存在：${file} 里没有 \`## ${anchor}：\` 小节`);
        } else {
            errors.push(`G2 「${key}」的正文列没给锚点（应为 \`${file}#${key}\`）`);
        }

        // G3 检查脚本真存在（检查列允许带参数，如 `--check`；路径只取第一个 token）
        if (check !== '—' && check !== '') {
            const scriptPath = join(ROOT, check.split(/\s+/)[0]);
            if (!io.exists(scriptPath)) errors.push(`G3 「${key}」的检查脚本不存在：${check}`);
        }

        // G4 强度与检查列一致
        const machineJudged = strength !== '靠 review';
        if (machineJudged && (check === '—' || check === '')) {
            errors.push(`G4 「${key}」标了「${strength}」却没给检查脚本（能机器判的别只写一句）`);
        }
        if (machineJudged && check === SELF) {
            errors.push(`G4 「${key}」标了「${strength}」，但检查指向 check-standards 自己（自指不算判据）`);
        }
    }

    // G5 反向：护栏区的每个脚本都要在表里出现（检查列带参数时只比脚本路径）
    const covered = new Set(rows.map((row) => row.check.split(/\s+/)[0]));
    for (const script of io.guards) {
        if (!covered.has(script)) {
            errors.push(`G5 sha.sh 在跑 ${script}，但 docs/standards/README.md 表里没有它（加了护栏没人知道）`);
        }
    }
    return errors;
}

/** 抠 sha.sh 的 check 护栏区（`local -a guards=(` 到 `_check_guards` 调用之间）里出现的脚本 */
export function guardScripts(shaText) {
    const begin = shaText.indexOf('local -a guards=(');
    const end = shaText.indexOf('_check_guards "${guards[@]}"');
    if (begin === -1 || end === -1 || end < begin) return { scripts: [], error: 'sha.sh 里找不到 check 护栏区（local -a guards=( … _check_guards）' };
    const region = shaText.slice(begin, end);
    const found = new Set();
    for (const line of region.split('\n')) {
        // 注释行不算护栏（那里会提生成脚本、历史脚本名，它们不参与 check）
        if (line.trim().startsWith('#')) continue;
        for (const match of line.matchAll(/scripts\/[\w.-]+\.(?:mjs|mts|sh)/g)) found.add(match[0]);
    }
    return { scripts: [...found].sort(), error: null };
}

const SELF_CASES = [
    {
        name: '正例：一行的表 + 正文锚点在 + 脚本在',
        rows: [{ key: 'demo', why: '演示', doc: 'demo.md#demo', strength: '机器强判', check: 'scripts/demo.sh' }],
        files: { 'docs/standards/README.md': '', 'docs/standards/demo.md': '## demo：演示\n' },
        guards: ['scripts/demo.sh'],
        want: 0,
    },
    {
        name: '反例：正文锚点缺失',
        rows: [{ key: 'demo', why: '演示', doc: 'demo.md#demo', strength: '机器强判', check: 'scripts/demo.sh' }],
        files: { 'docs/standards/README.md': '', 'docs/standards/demo.md': '## other：别的\n' },
        guards: ['scripts/demo.sh'],
        want: 1,
    },
    {
        name: '反例：机器强判却没有脚本',
        rows: [{ key: 'demo', why: '演示', doc: 'demo.md#demo', strength: '机器强判', check: '—' }],
        files: { 'docs/standards/README.md': '', 'docs/standards/demo.md': '## demo：演示\n' },
        guards: [],
        want: 1,
    },
    {
        name: '反例：护栏在跑但表里没写',
        rows: [{ key: 'demo', why: '演示', doc: 'demo.md#demo', strength: '机器强判', check: 'scripts/demo.sh' }],
        files: { 'docs/standards/README.md': '', 'docs/standards/demo.md': '## demo：演示\n' },
        guards: ['scripts/demo.sh', 'scripts/orphan.sh'],
        want: 1,
    },
];

function selfTest() {
    let failed = 0;
    for (const testCase of SELF_CASES) {
        const errors = validate(testCase.rows, {
            readText: (path) => {
                const found = Object.entries(testCase.files).find(([key]) => path.endsWith(key));
                return found === undefined ? null : found[1];
            },
            exists: (path) => Object.keys(testCase.files).some((key) => path.endsWith(key)) || testCase.rows.some((row) => path.endsWith(row.check)),
            guards: testCase.guards,
        });
        const ok = errors.length === testCase.want;
        console.log(`${ok ? '✓' : '✗'} ${testCase.name}（error ${errors.length}，期望 ${testCase.want}）`);
        if (!ok) {
            failed++;
            for (const error of errors) console.log(`    ${error}`);
        }
    }
    return failed === 0;
}

/**
 * `--run [key]`：按规范名分组跑各自的判据（`./sha.sh standards` 的实体）。
 * 靠 review 的行没有可跑的判据，只打印指到正文，不算失败。
 */
function runStandards(argv) {
    const want = argv.find((arg) => !arg.startsWith('--'));
    const { rows, error } = parseTable(readFileSync(README, 'utf8'));
    if (error !== null) {
        console.error(`✗ ${error}`);
        return 1;
    }
    const targets = want === undefined ? rows : rows.filter((row) => row.key === want);
    if (targets.length === 0) {
        console.error(`✗ 没有这条规范：${want}（--list 看全部）`);
        return 1;
    }
    let failed = 0;
    for (const row of targets) {
        const [script, ...extra] = row.check.split(/\s+/);
        if (row.check === SELF || script === '—' || script === '') {
            console.log(`· ${row.key.padEnd(22)} ${row.strength}（靠 review：照正文的「怎么查」自查）`);
            continue;
        }
        const runner = script.endsWith('.sh') ? 'bash' : script.endsWith('.mts') ? 'npx' : 'node';
        const args = runner === 'npx' ? ['tsx', script, ...extra] : [script, ...extra];
        const result = spawnSync(runner, args, { cwd: ROOT, encoding: 'utf8' });
        const ok = result.status === 0;
        if (!ok) failed++;
        console.log(`${ok ? '✓' : '✗'} ${row.key.padEnd(22)} ${row.strength.padEnd(5)} → ${row.check}`);
        if (!ok) {
            const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
            if (output !== '') console.log(output.split('\n').map((line) => `    ${line}`).join('\n'));
        }
    }
    console.log(`\n${targets.length - failed}/${targets.length} 通过`);
    return failed === 0 ? 0 : 1;
}

function main() {
    const argv = process.argv.slice(2);
    if (argv.includes('--self-test')) process.exit(selfTest() ? 0 : 1);
    if (argv.includes('--run')) {
        process.exit(runStandards(argv.filter((arg) => arg !== '--run')));
    }

    const readmeText = readFileSync(README, 'utf8');
    const { rows, error: tableError } = parseTable(readmeText);
    if (argv.includes('--list')) {
        console.log(`规范 ${rows.length} 条：`);
        for (const row of rows) console.log(`  ${row.strength.padEnd(5)} ${row.key.padEnd(22)} ${row.check}`);
        process.exit(0);
    }
    if (tableError !== null) {
        console.error(`✗ ${tableError}`);
        process.exit(1);
    }
    if (rows.length === 0) {
        console.error('✗ 规范表是空的（README 被改坏了，或表头/列数不对）');
        process.exit(1);
    }

    const shaText = readFileSync(SHA, 'utf8');
    const { scripts, error: guardError } = guardScripts(shaText);
    if (guardError !== null) {
        console.error(`✗ ${guardError}`);
        process.exit(1);
    }

    const errors = validate(rows, {
        readText: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
        exists: (path) => existsSync(path),
        guards: scripts,
    });
    if (errors.length > 0) {
        for (const error of errors) console.error(`✗ ${error}`);
        process.exit(1);
    }
    console.log(`✓ 规范索引自洽（${rows.length} 条；护栏区 ${scripts.length} 个脚本都在表里）`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
