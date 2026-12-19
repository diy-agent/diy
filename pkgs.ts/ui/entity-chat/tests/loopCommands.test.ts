// loopCommands.test.ts —— 输入框 `/loop:` slash 补全的候选与命令文本。
//
// 判据：敲 `/loo`（slashTriggerOf 给出 query=「loo」）能命中 `/loop:dev-review`；
// 选中后插入的命令是纯文本 `/loop:dev-review `（尾空格，接着写任务）；
// 非 loop 查询（`/诊断` 之类）不硬塞 loop 候选。
import { describe, expect, it } from 'vitest';

import { LOOP_COMMANDS, loopCommand, loopSlashItems } from '../src/loopCommands';

/** 与 Surface 的 fuzzyMatch 同规则的子序列匹配（测试不引 Surface，避免拖进整个聊天页） */
function fuzzy(query: string, target: string): boolean {
    const q = query.toLowerCase();
    if (q === '') return true;
    const t = target.toLowerCase();
    let i = 0;
    for (const ch of t) {
        if (ch === q[i]) i += 1;
        if (i === q.length) return true;
    }
    return false;
}

describe('loopSlashItems', () => {
    it('敲 `/loo`（query=loo）命中 `/loop:dev-review`', () => {
        const items = loopSlashItems('loo', fuzzy);
        expect(items.map((item) => item.label)).toEqual(['/loop:dev-review']);
        expect(items[0]?.value).toBe('/loop:dev-review ');
        expect(items[0]?.kind).toBe('loop');
    });

    it('`/loop:de`（query=loop de）也能命中；空 query 全部列出', () => {
        expect(loopSlashItems('loop de', fuzzy).map((item) => item.value)).toEqual(['/loop:dev-review ']);
        expect(loopSlashItems('', fuzzy)).toHaveLength(LOOP_COMMANDS.length);
    });

    it('不相关查询不命中', () => {
        expect(loopSlashItems('诊断', fuzzy)).toEqual([]);
    });

    it('loopCommand 尾部留空格（选中后直接接着写任务）', () => {
        expect(loopCommand('dev-review')).toBe('/loop:dev-review ');
    });
});
