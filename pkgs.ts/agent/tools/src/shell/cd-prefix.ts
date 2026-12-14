// @diy-agent/tools/src/shell/cd-prefix.ts — 把命令开头的 `cd X && rest` 折回 `cwd`（纯函数）
//
// 为什么需要它（2026-12-12 用户实测）：「cwd 收成必填之后，**一样没人用** —— 你看你自己都不用，
// 宁可 `cd …`」。当天的会话里模型（包括写这行注释的那个）25 步内写了 8 次 `cd xx && …`。
//
// 结论：**必填只保证字段在，不保证这个值是真的执行目录**。所以在执行层兜一层：
// 命令以 `cd <目录> && <rest>` 开头时，把那个目录当成这次真正的执行目录、命令只留 rest ——
// 语义完全等价（shell 里 `cd X && rest` 就是「在 X 里跑 rest」），但从此结果头里的 cwd 是真的，
// 界面卡片也照着它画，模型下一次就不必再写 cd。
//
// 保守识别（宁可不折，也不能折错）：
//   · 只认**开头第一个** `cd`（后面接 `&&`），不管 `; ` / `||` / 管道后面的；
//   · 目录里出现 `$` / 反引号 / 通配 / 花括号 / 重定向 / 分号 —— **一律不动**（那些要 shell 展开，
//     折错了会换个目录跑，比不折危险得多）；
//   · `cd` 后面没有 `&& rest`（单独一条 cd）也不动：那本身就没什么可跑的。

/** 折出来的结果：`cwd` 缺省 = 命令里没写 `cd X &&`（调用方用参数里的 cwd） */
export interface CdFolded {
    /** 折出来的目录（原样，未解析：可能是相对路径或 `~/x`） */
    cwd?: string;
    /** 真正要跑的命令（折掉 `cd X &&` 前缀） */
    command: string;
}

/** 不能出现在「可折的目录」里的字符：一旦要 shell 展开，折进 cwd 就等于换了个目录 */
const UNSAFE = /[$`*?{}()<>|;&\\]/;

/**
 * 折 `cd X && rest`。折不了（不安全 / 形状不匹配）就原样返回、`cwd` 不给。
 *
 * 认的三种目录写法：`cd /abs/path`、`cd "路径 带空格"`、`cd ~/rel`（相对路径交给调用方按房间目录解析）。
 */
export function foldCdPrefix(command: string): CdFolded {
    const text = command.replace(/^\s+/, '');
    // 目录三种写法：双引号 / 单引号（可以有空格）/ 裸 token；后面必须接 `&& rest`
    const m = /^cd\s+(?:"([^"]*)"|'([^']*)'|(\S+))\s*&&\s*([\s\S]*)$/.exec(text);
    if (m === null) return { command };
    const dir = m[1] ?? m[2] ?? m[3] ?? '';
    // 空 / `cd -`（依赖 shell 的上一目录）/ 需 shell 展开的，一律不折
    if (dir === '' || dir === '-' || UNSAFE.test(dir)) return { command };
    const body = (m[4] ?? '').trim();
    if (body === '') return { command };
    return { cwd: dir, command: body };
}
