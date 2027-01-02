// index.ts — dev 的**运行目录唯一真源**。
//
// 为什么单独成包（##518）：实例注册表的位置原先在 4 处各写一遍（workbench / diy-app / apps/web /
// remote 的 local 发现器），dev 启动器再写一遍读侧 —— 改一次目录要改五个地方，且必然漏。
// 现在只在这里定义：**别人一律 `import { registryDir } from "@diy-agent/dev-paths"`**。
//
// 位置（用户裁）：`~/.diy/dev/apps/<pid>.json`
//   · 挂在 `.diy` 下 = 与生产数据同根但独立分区，一眼能看出「这是 dev 工具的运行目录」；
//   · 不写进任何 DIY_HOME（lab 的 build/lab/home）：注册表描述的是**本机有哪些实例**，
//     跨数据根，属于设备级，不属于某个实例的数据根。
//
// 2026-12-21：旧位置 `~/.diy-instances` 的一次性搬家函数（`legacyRegistryDir` /
// `migrateLegacyRegistry`）已删 —— 运行时零调用，只有单测在调。

import { mkdirSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';

/** 真实家目录（不读 $HOME：测试 / 隔离实例会改写它） */
export function realHomeDir(): string {
    try {
        return userInfo().homedir || homedir();
    } catch {
        return homedir();
    }
}

/** dev 根目录（`DIY_DEV_HOME` 可覆盖；缺省 `~/.diy/dev`） */
export function devRoot(env: NodeJS.ProcessEnv = process.env): string {
    const override = env['DIY_DEV_HOME'];
    if (override !== undefined && override.trim() !== '') return override.trim();
    return join(realHomeDir(), '.diy', 'dev');
}

/** 实例注册表目录（`DIY_INSTANCE_REGISTRY` 可覆盖，测试隔离用）；缺省 `<devRoot>/apps` */
export function registryDir(env: NodeJS.ProcessEnv = process.env): string {
    const override = env['DIY_INSTANCE_REGISTRY'];
    if (override !== undefined && override.trim() !== '') return override.trim();
    return join(devRoot(env), 'apps');
}

/** 确保注册表目录存在（写侧调用） */
export function ensureRegistryDir(env: NodeJS.ProcessEnv = process.env): string {
    const dir = registryDir(env);
    mkdirSync(dir, { recursive: true });
    return dir;
}
