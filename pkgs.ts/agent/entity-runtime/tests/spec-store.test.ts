// spec-store 的落盘规则（2026-12-06 u164/u165）。
//
// 钉的是用户定的那三条：
//   ① 一个 spec = 一个目录（还可能有别的资源），不是单文件
//   ② 每次发布 = 新增版本目录，旧版本留着 —— 因为「用以对比差异」
//   ③ 内置是**模版**：初始化时拷一份到生产目录，之后两边没关系（改过就不再盖回去）

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    isSpecId,
    latestVersion,
    listSpecDirs,
    listVersions,
    publishSpecVersion,
    readSpecVersion,
    readSpecVersionDetailed,
    renderSpecYaml,
    seedBuiltinSpecs,
    specDir,
    specsRoot,
    specVersionDir,
    writeSpecVersion,
} from '../src/spec-store';

let home = '';

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'diy-spec-'));
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

const SPEC = {
    name: '开发评审',
    stages: [
        { id: 'dev', name: '实现', executor: { type: 'bot' as const, data: { instruction: '做' } } },
        { id: 'end', name: '结束', executor: { type: 'end' as const } },
    ],
};

describe('磁盘形状', () => {
    it('spec 根在 <home>/flow/specs 下（用户指定的位置）', () => {
        expect(specsRoot('/h')).toBe(join('/h', 'flow', 'specs'));
        expect(specDir('/h', 'dev-review')).toBe(join('/h', 'flow', 'specs', 'dev-review'));
        expect(specVersionDir('/h', 'dev-review', 2)).toBe(
            join('/h', 'flow', 'specs', 'dev-review', '2'),
        );
    });

    it('写一版 = 建 <id>/<version>/spec.yaml', () => {
        expect(writeSpecVersion(home, 'dev-review', 1, SPEC)).toBe(true);
        const file = join(specVersionDir(home, 'dev-review', 1), 'spec.yaml');
        expect(existsSync(file)).toBe(true);
        const text = readFileSync(file, 'utf8');
        expect(text).toContain('name: 开发评审');
        expect(text).toContain('id: dev');
    });

    it('附属资源写在同一个版本目录里（用户：每个工作流是一个完整的目录）', () => {
        writeSpecVersion(home, 'with-assets', 1, {
            ...SPEC,
            assets: { 'prompts/review.md': '你怎么审', 'scripts/check.sh': '#!/bin/sh\necho hi\n' },
        });
        const dir = specVersionDir(home, 'with-assets', 1);
        expect(readFileSync(join(dir, 'prompts/review.md'), 'utf8')).toBe('你怎么审');
        expect(readFileSync(join(dir, 'scripts/check.sh'), 'utf8')).toContain('echo hi');
    });
});

describe('版本目录（用以对比差异）', () => {
    it('多版并存，旧版不被覆盖', () => {
        writeSpecVersion(home, 's', 1, SPEC);
        writeSpecVersion(home, 's', 2, { ...SPEC, name: '改过的' });

        expect(listVersions(home, 's')).toEqual([1, 2]);
        expect(latestVersion(home, 's')).toBe(2);
        // 关键：第 1 版还在，而且内容没被第 2 版盖掉 —— 这是「能对比差异」的前提
        expect(readFileSync(join(specVersionDir(home, 's', 1), 'spec.yaml'), 'utf8')).toContain('name: 开发评审');
        expect(readFileSync(join(specVersionDir(home, 's', 2), 'spec.yaml'), 'utf8')).toContain('name: 改过的');
    });

    it('同一个版本号写两次 → 拒绝（静默覆盖会把历史抹掉）', () => {
        expect(writeSpecVersion(home, 's', 1, SPEC)).toBe(true);
        expect(writeSpecVersion(home, 's', 1, { ...SPEC, name: '想盖掉' })).toBe(false);
        // 原内容还在
        expect(readFileSync(join(specVersionDir(home, 's', 1), 'spec.yaml'), 'utf8')).toContain('name: 开发评审');
    });

    it('版本号只认数字目录（1.bak / notes 之类不算版本）', () => {
        writeSpecVersion(home, 's', 1, SPEC);
        mkdirSync(join(specDir(home, 's'), 'notes'), { recursive: true });
        writeFileSync(join(specDir(home, 's'), '1.bak'), 'x', 'utf8');
        expect(listVersions(home, 's')).toEqual([1]);
    });

    it('没有版本时 latestVersion = 0（而不是 NaN / undefined）', () => {
        expect(latestVersion(home, '从没初始化过')).toBe(0);
    });
});

describe('内置模版初始化（幂等）', () => {
    const BUILTINS = {
        'dev-review': SPEC,
        'dev-review-pr': { ...SPEC, name: '开发评审 + PR' },
    };

    it('第一次跑：每份模版种到 version 1', () => {
        const result = seedBuiltinSpecs(home, BUILTINS);
        expect(result.seeded.sort()).toEqual(['dev-review', 'dev-review-pr']);
        expect(result.skipped).toEqual([]);
        expect(latestVersion(home, 'dev-review')).toBe(1);
    });

    it('第二次跑：全部跳过（幂等，不会种出 2/ 来）', () => {
        seedBuiltinSpecs(home, BUILTINS);
        const again = seedBuiltinSpecs(home, BUILTINS);
        expect(again.seeded).toEqual([]);
        expect(again.skipped.sort()).toEqual(['dev-review', 'dev-review-pr']);
        // 关键：没有多出版本目录
        expect(listVersions(home, 'dev-review')).toEqual([1]);
    });

    it('用户改过之后（有 2/）不再拿模版盖回去', () => {
        seedBuiltinSpecs(home, BUILTINS);
        writeSpecVersion(home, 'dev-review', 2, { ...SPEC, name: '用户改的' });

        seedBuiltinSpecs(home, BUILTINS);
        expect(listVersions(home, 'dev-review')).toEqual([1, 2]);
        // 用户那版还在，且是最新 —— 初始化没有回滚它
        expect(latestVersion(home, 'dev-review')).toBe(2);
        expect(readFileSync(join(specVersionDir(home, 'dev-review', 2), 'spec.yaml'), 'utf8')).toContain(
            'name: 用户改的',
        );
    });

    // ★ 下面这条才是「有没有版本检查」的**鉴别性**用例。
    //
    // 上一条不够：用户有 2/ 时，就算去掉版本检查、盲目去写 1/，`writeSpecVersion` 也会因为
    // 「1/ 已存在」而拒绝 —— 结果碰巧一样，测试假绿（反向验证时实测过：挖掉检查仍 13 passed）。
    // 真正区分两者的是「version 1 被删掉」：用户可能是**故意删的**（清掉错的初版）。
    //   · 有版本检查（现在）：看得到 2/ ⇒ 跳过 ⇒ 不会把 1/ 复活
    //   · 没版本检查：只问「1/ 在不在」⇒ 不在就写 ⇒ **把用户删掉的初版又种回来**
    it('用户删掉了 v1、只留 v2 → 不把 v1 复活（版本检查的鉴别性用例）', () => {
        seedBuiltinSpecs(home, BUILTINS);
        writeSpecVersion(home, 'dev-review', 2, { ...SPEC, name: '用户改的' });
        rmSync(specVersionDir(home, 'dev-review', 1), { recursive: true, force: true });

        seedBuiltinSpecs(home, BUILTINS);

        // 没有被复活的 1/
        expect(listVersions(home, 'dev-review')).toEqual([2]);
        expect(existsSync(specVersionDir(home, 'dev-review', 1))).toBe(false);
    });
});

describe('yaml 渲染', () => {
    it('不写 version / builtin 这类元信息（版本由目录名表达，避免两份真相）', () => {
        const text = renderSpecYaml(SPEC);
        expect(text).not.toContain('version');
        expect(text).not.toContain('builtin');
    });

    it('human 阶段没有 instruction 时不写空串（少噪声 diff）', () => {
        const text = renderSpecYaml(SPEC);
        const endBlock = text.slice(text.indexOf('id: end'));
        expect(endBlock).not.toContain('instruction');
    });

    it('instruction 有多行时保留换行', () => {
        const text = renderSpecYaml({
            name: 'x',
            stages: [
                {
                    id: 'a',
                    name: 'A',
                    executor: { type: 'bot', data: { instruction: '第一行\n第二行' } },
                },
            ],
        });
        // yaml 会把它折成块标量或带引号的形式，两种都行 —— 只要两行都在
        expect(text).toContain('第一行');
        expect(text).toContain('第二行');
    });
});

describe('读回与发布（u166）', () => {
    it('写进去的 yaml 能读回来（往返不丢信息）', () => {
        writeSpecVersion(home, 's', 1, SPEC);
        const back = readSpecVersion(home, 's', 1);
        expect(back).toBeDefined();
        expect(back!.name).toBe('开发评审');
        expect(back!.stages.map((s) => s.id)).toEqual(['dev', 'end']);
        expect(back!.stages[0]!.executor).toEqual({ type: 'bot', data: { instruction: '做' } });
    });

    it('多行 instruction 往返后换行还在', () => {
        writeSpecVersion(home, 's', 1, {
            name: 'x',
            stages: [{ id: 'a', name: 'A', executor: { type: 'bot', data: { instruction: '第一行\n第二行' } } }],
        });
        const back = readSpecVersion(home, 's', 1)!.stages[0]!;
        expect(back.executor).toEqual({ type: 'bot', data: { instruction: '第一行\n第二行' } });
    });

    it('读不到时返回 undefined，并把原因说清楚（不抛）', () => {
        expect(readSpecVersion(home, 'no-such-spec', 1)).toBeUndefined();
        const detailed = readSpecVersionDetailed(home, 'no-such-spec', 1);
        expect(detailed.file).toBeUndefined();
        expect(detailed.reason).toContain('没有这个文件');
    });

    it('yaml 被人手工改坏 → 返回 undefined + 解析失败原因', () => {
        mkdirSync(specVersionDir(home, 's', 1), { recursive: true });
        writeFileSync(join(specVersionDir(home, 's', 1), 'spec.yaml'), 'name: [unclosed\n', 'utf8');
        const detailed = readSpecVersionDetailed(home, 's', 1);
        expect(detailed.file).toBeUndefined();
        expect(detailed.reason).toContain('yaml 解析失败');
    });

    it('发布：版本号 = 现有最大 + 1', () => {
        expect(publishSpecVersion(home, 's', SPEC)).toBe(1);
        expect(publishSpecVersion(home, 's', { ...SPEC, name: '第二版' })).toBe(2);
        expect(listVersions(home, 's')).toEqual([1, 2]);
    });

    it('发布前删掉过旧版本 → 仍按实际最大号 +1（不撞号、不留空洞）', () => {
        publishSpecVersion(home, 's', SPEC); // 1
        publishSpecVersion(home, 's', SPEC); // 2
        rmSync(specVersionDir(home, 's', 1), { recursive: true, force: true }); // 删掉 1
        // 现有最大 = 2 → 下一个是 3（而不是「改成 1」把历史弄乱）
        expect(publishSpecVersion(home, 's', SPEC)).toBe(3);
        expect(listVersions(home, 's')).toEqual([2, 3]);
    });

    it('★ 改 yaml 后读到的是新内容（「不用重构建就生效」的机制）', () => {
        writeSpecVersion(home, 's', 1, SPEC);
        expect(readSpecVersion(home, 's', 1)!.stages.map((x) => x.id)).toEqual(['dev', 'end']);

        // 模拟用户/bot 直接改文件（不经任何 API）—— 发布一版新的
        publishSpecVersion(home, 's', {
            name: '改过',
            stages: [{ id: 'only', name: '只剩一段', executor: { type: 'bot', data: { instruction: 'x' } } }],
        });

        // 读「最新版」拿到的是新的 —— 这就是 specOf 走的那条路
        const latest = latestVersion(home, 's');
        expect(latest).toBe(2);
        expect(readSpecVersion(home, 's', latest)!.stages.map((x) => x.id)).toEqual(['only']);
        // 旧版没被动过（对比差异的基础）
        expect(readSpecVersion(home, 's', 1)!.stages.map((x) => x.id)).toEqual(['dev', 'end']);
    });
});

// ── review 时发现的三个漏洞（2026-12-06，u170）─────────────────────────────
//
// 都来自「specId 是外部输入、路径是拼出来的、发布是并发的」这三件事叠在一起。
// 每一条都实测过能触发，不是假想。
describe('安全与健壮性（review 发现）', () => {
    it('★ specId 不能穿越出数据根（实测过能写出界，不是理论风险）', () => {
        // 反例：join(home, 'flow/specs', '../../x') → 落到数据根外面
        for (const evil of ['../../tmp/evil', '..', '../x', 'a/../../b']) {
            expect(isSpecId(evil)).toBe(false);
            expect(() => specVersionDir(home, evil, 1)).toThrow(/specId 不合法/);
            expect(() => publishSpecVersion(home, evil, SPEC)).toThrow(/specId 不合法/);
        }
    });

    it('危险字符一个都不放过，但正常名字（含中文）要能用', () => {
        for (const bad of ['/etc/passwd', 'a b', 'a.b', 'a\\b', '', '-a', 'x'.repeat(65)]) {
            expect(isSpecId(bad)).toBe(false);
        }
        for (const good of ['dev-review', 'push-test', '我的流程', 'a1', 'A_b-9']) {
            expect(isSpecId(good)).toBe(true);
        }
    });

    it('磁盘上有非法目录名时，列表跳过它而不是整体崩掉', () => {
        // 手工建的目录 / .DS_Store 之类 —— 不跳过的话调用方拿 id 去 specDir 会抛，
        // 一个脏目录名能弄死一屏定义
        mkdirSync(join(specsRoot(home), 'My Spec'), { recursive: true });
        mkdirSync(join(specsRoot(home), '.DS_Store'), { recursive: true });
        writeSpecVersion(home, 'good-one', 1, SPEC);
        expect(listSpecDirs(home)).toEqual(['good-one']);
    });

    it('读路径对非法 specId 不抛（返回「读不到」，让 specOf 的回落链接住）', () => {
        expect(listVersions(home, '../../x')).toEqual([]);
        expect(readSpecVersion(home, '../../x', 1)).toBeUndefined();
        expect(latestVersion(home, '../../x')).toBe(0);
    });

    it('★ 写内容失败 → 回滚刚建的目录，不留下「空版本占坑」', () => {
        // 让 spec.yaml 无法写入：先占位一个同名目录（writeSpecVersion 会 EEXIST 早退）
        // 这里要测的是**写入过程中**失败，用「assets 里给一个非法路径」来制造
        expect(() =>
            writeSpecVersion(home, 'boom', 1, {
                ...SPEC,
                assets: { 'ok.txt': 'a', 'bad\u0000name': 'b' }, // NUL 字节在文件名里必然失败
            }),
        ).toThrow();
        // 关键：目录被收掉了，这个版本号没被占住
        expect(existsSync(specVersionDir(home, 'boom', 1))).toBe(false);
        expect(listVersions(home, 'boom')).toEqual([]);
        // 于是可以正常发布 1
        expect(publishSpecVersion(home, 'boom', SPEC)).toBe(1);
    });
});
