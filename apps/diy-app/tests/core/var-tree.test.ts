// tests/core/var-tree.test.ts — 变量契约的两种派生（树 / 扁平清单）
import { describe, expect, it } from "vitest";
import { AssembleGlobalsSchema } from "@diy-agent/entity-runtime";
import { buildValueTree, buildVarTree, flattenVars, type VarNode } from "../../src/shared/var-tree";

/** 两种树（契约 VarNode / 值 ValueNode）共用：按名字深度优先找节点 */
function find<N extends { name: string; children?: N[] }>(nodes: N[], name: string): N | undefined {
  for (const n of nodes) {
    if (n.name === name) return n;
    const hit = find(n.children ?? [], name);
    if (hit) return hit;
  }
  return undefined;
}

describe("变量树（变量定义 view 的数据源）", () => {
  const tree = buildVarTree(AssembleGlobalsSchema);

  it("路径逐段成节点：diy → cli（两跳），而不是一行 diy.cli", () => {
    const diy = find(tree, "diy");
    expect(diy?.type).toBe("object");
    expect(diy?.children?.map((c) => c.name)).toEqual(["cli", "home"]);
    expect(find(tree, "cli")?.type).toBe("string");
    // 说明来自 zod .describe()
    expect(find(tree, "cli")?.desc).toContain("CLI 入口");
  });

  it("map 型节（chain）是 record：键来自数据，不展开元素节点", () => {
    // 2026-12-13（#18）：chain 从数组改成 map（键 = 文件路径）—— 键是动态的，
    // 静态契约穷举不了，所以这里**没有**元素取值节点；值结构在 help 段里讲。
    const chain = find(tree, "chain");
    expect(chain?.type).toBe("record");
    expect(chain?.children ?? []).toEqual([]);

    const skills = find(tree, "skills");
    expect(skills?.children?.map((c) => c.name)).toEqual(["[Skill]"]);
    expect(skills!.children![0]!.children?.map((c) => c.name)).toEqual(["name", "desc"]);
  });

  it("cwd 的布尔字段（含 optional/nullable 之外的普通叶子）", () => {
    const cwd = find(tree, "cwd");
    expect(cwd?.children?.map((c) => c.name)).toEqual([
      "path",
      "note",
      "isFallback",
      "isTaskDir",
      "isAppDir",
    ]);
    expect(find(tree, "isFallback")?.type).toBe("boolean");
  });
});

describe("扁平清单（引擎静态校验的数据源）", () => {
  const flat = flattenVars(AssembleGlobalsSchema);
  const paths = flat.map((v) => v.path);

  it("叶子与容器都在，根对象不算路径", () => {
    expect(paths).toContain("diy.cli");
    expect(paths).toContain("cwd.isFallback");
    expect(paths).toContain("chain");
    expect(paths).toContain("diy"); // 对象自身也在（{{diy}} → "是对象，不能插值"）
    expect(paths).not.toContain(""); // 根不是路径
    expect(paths.some((p) => p.includes("[]"))).toBe(false); // 不下钻元素（粗类型不建模）
  });

  it("类型是粗粒度枚举（引擎只看这五种）", () => {
    const types = new Set(flat.map((v) => v.type));
    for (const t of types) expect(["string", "number", "boolean", "array", "object"]).toContain(t);
    // chain 是 map（record）→ 给引擎的粗粒度类型是 object（见 var-tree 的 record → object）
    expect(flat.find((v) => v.path === "chain")?.type).toBe("object");
    expect(flat.find((v) => v.path === "skills")?.type).toBe("array");
  });
});

describe("值树（变量值 view 的数据源：契约结构 + 本次注入的实际值）", () => {
  const values = {
    diy: { cli: "/repo/diy.sh", home: "/tmp/home" },
    project: { path: "/repo" },
    task: {
      uri: "projects/1/tasks/2",
      title: "布局核对",
      state: "active",
      body: "多行\n正文",
      dir: "/tmp/home/projects/1/tasks/2",
    },
    cwd: { path: "/repo", note: "", isFallback: false, isTaskDir: true, isAppDir: false },
    // 2026-12-13（#18）：chain 是 map（键 = 文件路径），不再是数组
    chain: {
      "/Users/ccc/AGENTS.md": { scope: "/Users/ccc", content: "# 根规则" },
      "/repo/AGENTS.md": { scope: "/repo", content: "# 仓库规则" },
    },
    skills: [],
  };
  const tree = buildValueTree(AssembleGlobalsSchema, values);

  it("叶子挂实际值（diy.cli 的值就是本 worktree CLI）；多行值折成一行", () => {
    expect(find(tree, "cli")?.value).toBe("/repo/diy.sh");
    expect(find(tree, "body")?.value).toBe("多行⏎正文");
    expect(find(tree, "isFallback")?.value).toBe("false");
  });

  it("map 型节的键进「值」文案（值树不按动态键展开子节点）", () => {
    const chain = find(tree, "chain");
    expect(chain?.value).toContain("/Users/ccc/AGENTS.md");
    expect(chain?.value).toContain("/repo/AGENTS.md");
    // 现状：键来自数据（文件路径），值树不展开 —— 值字段的结构看 help 段
    expect(chain?.children ?? []).toEqual([]);
  });

  it("空数组/未定义：值显示为空数组并标 missing（一眼看出这次没数据）", () => {
    const skills = find(tree, "skills");
    expect(skills?.value).toBe("空数组");
    expect(skills?.missing).toBe(true);
    expect(skills?.children).toEqual([]);
    const noTask = buildValueTree(AssembleGlobalsSchema, { ...values, task: undefined });
    expect(find(noTask, "task")?.missing).toBe(true);
  });
});
