// schema-doc.test.ts —— help 结构说明的裁剪（pruneSchemaDoc）。
//
// 判据：map 型节的动态单元是引号段（`mounts['skill:demo']` / `skills['a']`），按 JSONPath
// 切段后要保住这一节的结构说明；普通点段照旧裁剪；没出现的顶层键不出现。
import { describe, expect, it } from 'vitest';

import { pruneSchemaDoc } from '../src/schema/schema-doc.js';

const doc = {
    mounts: { desc: '挂载资源', type: 'object' },
    skills: { desc: '技能清单', type: 'object', values: { type: 'string' } },
    diy: { desc: '本体', cli: { desc: 'CLI' } },
};

describe('pruneSchemaDoc', () => {
    it('动态 map 单元（引号段）：保留该节整份结构说明', () => {
        const pruned = pruneSchemaDoc(doc, ["mounts['skill:demo']", "skills['a']"]);
        expect(pruned).toEqual({
            mounts: { desc: '挂载资源', type: 'object' },
            skills: { desc: '技能清单', type: 'object', values: { type: 'string' } },
        });
    });

    it('普通点段照旧裁剪；未出现的顶层键不出现', () => {
        const pruned = pruneSchemaDoc(doc, ['diy.cli']);
        expect(pruned).toEqual({ diy: { desc: '本体', cli: { desc: 'CLI' } } });
        expect(pruned).not.toHaveProperty('skills');
        expect(pruned).not.toHaveProperty('mounts');
    });
});
