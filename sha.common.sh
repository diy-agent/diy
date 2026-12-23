#!/usr/bin/env bash
# shellcheck disable=SC2329  # 忽略函数未被使用的警告
# shellcheck disable=SC2034  # primary appears unused. Verify use (or export if used externally).shellcheckSC2034
## 开启globstar模式，允许使用**匹配所有子目录,bash4特性，默认是关闭的
shopt -s globstar

# On Mac OS, readlink -f doesn't work, so use._real_path get the real path of the file
__SHA_COMMON_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/" && pwd)

# --- 1. M3 原子颜色 (Raw Components) ---
# Primary Colors
m3_primary="48;5;55"
m3_on_primary="38;5;255"
m3_primary_container="48;5;117"
m3_on_primary_container="38;5;15"
m3_primary_fixed="48;5;117"
m3_primary_fixed_dim="48;5;81"
m3_on_primary_fixed="38;5;15"
m3_on_primary_fixed_variant="38;5;30"

# Secondary Colors
m3_secondary="48;5;66"
m3_on_secondary="38;5;255"
m3_secondary_container="48;5;153"
m3_on_secondary_container="38;5;15"
m3_secondary_fixed="48;5;153"
m3_secondary_fixed_dim="48;5;117"
m3_on_secondary_fixed="38;5;15"

# Tertiary Colors
m3_tertiary="48;5;23"
m3_on_tertiary="38;5;255"
m3_tertiary_container="48;5;189"
m3_on_tertiary_container="38;5;15"
m3_tertiary_fixed="48;5;189"
m3_tertiary_fixed_dim="48;5;153"
m3_on_tertiary_fixed="38;5;15"

# Surface Colors
m3_surface="48;5;234"
m3_on_surface="38;5;255"
m3_surface_dim="48;5;229"
m3_surface_bright="48;5;248"
m3_surface_container="48;5;237"
m3_surface_container_lowest="48;5;233"
m3_surface_container_low="48;5;235"
m3_surface_container_medium="48;5;240"
m3_surface_container_high="48;5;243"
m3_surface_container_highest="48;5;246"
m3_surface_variant="48;5;243"
m3_on_surface_variant="38;5;244"
m3_inverse_surface="48;5;255"
m3_inverse_on_surface="38;5;16"

# Background
m3_background="48;5;234"
m3_on_background="38;5;255"

# Error Colors
m3_error="48;5;124"
m3_on_error="38;5;255"
m3_error_container="48;5;162"
m3_on_error_container="38;5;15"

# Other Roles
m3_outline="38;5;244"
m3_outline_variant="38;5;248"
m3_inverse_primary="38;5;16"
m3_scrim="38;5;0"
m3_shadow="38;5;0"

# 语义原子
m3_success="48;5;28"
m3_on_success="38;5;255"
m3_warning="48;5;214"
m3_on_warning="38;5;16"
m3_info="48;5;31"
m3_on_info="38;5;255"

# 顶层合成色直接可用 (ANSI SGR格式: \033[fg;bg;attrm)
_color_compose() {
    printf "\033[%s;%s;1m" "$1" "$2"
}

# --- 上色开关 ---
# 只在「stdout 与 stderr 都是终端」时上色；管道 / 重定向 / CI / agent 日志一律给纯文本。
# 原因：run() 的命令追踪行和三段彩色 info 行在非终端里没人解释 SGR，日志里就是
# `[38;5;255;48;5;55;1m./sha.sh:54 _ws_run() ...` 这种乱码（`./sha.sh sync 2>&1 | tail` 现场）。
# VSCode 的 cmd+点击跳转靠 `./sha.sh:106` 这段文本，不靠颜色 ⇒ 去色不损功能。
# NO_COLOR=<任意非空值>（https://no-color.org）可在真终端里再强制关掉。
_sha_color_on() {
  if [[ -n "${NO_COLOR:-}" ]]; then return 1; fi
  [[ -t 1 && -t 2 ]]
}

if _sha_color_on; then
primary=$(_color_compose "$m3_on_primary" "$m3_primary")
secondary=$(_color_compose "$m3_on_secondary" "$m3_secondary")
tertiary=$(_color_compose "$m3_on_tertiary" "$m3_tertiary")
success=$(_color_compose "$m3_on_success" "$m3_success")
error=$(_color_compose "$m3_on_error" "$m3_error")
warning=$(_color_compose "$m3_on_warning" "$m3_warning")
info=$(_color_compose "$m3_on_info" "$m3_info")
surface=$(_color_compose "$m3_on_surface" "$m3_surface")
surface_container=$(_color_compose "$m3_on_surface" "$m3_surface_container")
surface_variant=$(_color_compose "$m3_on_surface_variant" "$m3_surface_variant")
inverse_surface=$(_color_compose "$m3_inverse_on_surface" "$m3_inverse_surface")
outline="\033[${m3_outline}m"
reset=$(printf '\033[0m')
else
primary=''; secondary=''; tertiary=''; success=''; error=''; warning=''; info=''
surface=''; surface_container=''; surface_variant=''; inverse_surface=''
outline=''; reset=''
fi

# 测试所有构造的颜色
_test_colors() {
  local composite_colors=(
    "primary" "secondary" "tertiary" "success" "error" "warning" "info"
    "surface" "surface_container" "surface_variant" "inverse_surface" "outline"
  )

  echo "--- Material Design 3 Composite Colors ---"
  for name in "${composite_colors[@]}"; do
    local val="${!name}"
    printf "%-20s : %b Color Test %b\n" "$name" "$val" "$reset"
  done
}

# 清晰的函数调用日志，替代 `set -x` 功能
#
# Usage:   _run <some cmd>
# Example: _run docker compose up
#
# 假设你的./sake 脚本里有个函数：
# up() {
#   _run docker compose up;  # ./sake 的 22行
# }
# 运行`./sake up`后打印日志：
# 🔵 ./sake:22 up() ▶︎【/home/ubuntu/current_work_dir$ docker compose up】
# 你可以清晰的看到:
#   - 在脚本的哪一行: ./sake:22
#   - 哪个函数: up()
#   - 在哪个工作目录: /home/ubuntu/current_work_dir
#   - 执行了什么: docker compose up
# 在vscode中，按住macbook的cmd键,点终端上输出的‘./sake:106’, 可以让编辑器跳转到对应的脚本行，很方便
# 获取调用栈的原理：
#   `caller 0`输出为`22 foo ./sake`，即调用_run函数的调用栈信息：行号、函数,脚本
# 行首的调用者信息：脚本:行 命令名() 当前目录 命令
#
# 为什么不用 `caller 0 | awk` + `sed`：那是**每条命令 4 个子进程**（caller/awk/sed×2）。
# Windows 上一次子进程启动就是 30~100ms ⇒ 5 个 run 就多出 1.5s（实测本条 build-pkgs 的 2.4s
# 谜之开销全在这）。BASH_SOURCE / BASH_LINENO 是 bash 内建，零子进程；`${var/#pat/rep}`
# 同理（bash 3.2+ 的字符串替换，不需 sed）。
run() {
  local caller_script="${BASH_SOURCE[1]}"
  caller_script="${caller_script/#$HOME/~}"

  local caller_line="${BASH_LINENO[0]}"
  # 把 /home/ubuntu/current_work_dir 替换为 ~/current_work_dir 短格式
  local current_pwd="${PWD/#$HOME/~}"
  # FUNCNAME[1] = 调 run 的那个函数（被 source 进来时可能是空串，故兜底空值）
  local caller_fn="${FUNCNAME[1]:-}"
  local color_caller="${secondary}${caller_script}:${caller_line} ${caller_fn}() ${reset}"
  local color_pwd="${info}${current_pwd} ${reset}"

  # 只给包含空格的参数加上引号，方便复制粘贴
  local quoted_cmd=""
  for arg in "$@"; do
    if [[ "$arg" == *" "* ]]; then
      quoted_cmd+="\"$arg\" "
    else
      quoted_cmd+="$arg "
    fi
  done
  # 移除末尾多余的空格
  quoted_cmd="${quoted_cmd% }"

  local color_cmd="${primary}${quoted_cmd}${reset}"
  echo "$color_caller$color_pwd$color_cmd" >&2
  "$@"
}

# ── npx 快路径：Windows 上 3.6s/次 → 0.45s/次（2026-10-31 实测）────────────────
# 本仓的 `npx X` 全是 workspace 本地 bin（tsc / vitest / oxlint / oxfmt / tsx…）。
# npm 的 npx 每次都点一个 npm 进程并解析 bin（本机 `npx tsc -p …` 3.6s，而 `node
# node_modules/typescript/bin/tsc -p …` 0.43s —— **8 倍全在启动开销上**）；
# `.bin/X` 正是它解析出来的 shim，语义相同：`npx foo a b` ≡ `node_modules/.bin/foo a b`。
# 所以：能命中本地 bin 就直执，否则（`npx --yes pkg` / 真要用远端包）回落真正的 npx。
# 为什么用函数覆盖而不是改 20 个包：函数优先于外部命令，一处覆盖全仓（且 `run npx …` 照样生效）。
npx() {
  case "${1:-}" in
    '' | -*) command npx "$@"; return $? ;;
  esac
  local bin="$__SHA_COMMON_DIR/node_modules/.bin/$1"
  if [[ -x "$bin" ]]; then
    shift
    "$bin" "$@"
    return $?
  fi
  command npx "$@"
}

# run pwd
# shellcheck source=../vendor/sha.bash
# vendor/sha 是 **git subtree**（内容在本仓历史里，2026-11-28 从 submodule 改来，##44）：
# checkout 完整就必然在，不再是「要不要联网拉一次」的事情。
# 所以这里**不再自动 `git submodule update --init`** —— 那条命令在弱网下会挂几十秒甚至失败，
# 而它修的是一份本该已经躺在盘上的目录（新 worktree 慢的主因之一）。
# 缺失只可能是浅克隆 / sparse-checkout / 手工删：报清楚怎么补，不猜、不联网。
if [ ! -d "$__SHA_COMMON_DIR/vendor/sha" ] || [ -z "$(ls -A "$__SHA_COMMON_DIR/vendor/sha" 2>/dev/null)" ]; then
  echo "${error}vendor/sha 缺失（它是 git subtree，内容在本仓历史里，不是子模块）${reset}" >&2
  echo "  · 浅克隆 / sparse-checkout 挡住：${info}git fetch --unshallow${reset}（或取消 sparse-checkout）" >&2
  echo "  · 手工删掉了：${info}git checkout HEAD -- vendor/sha${reset}" >&2
  exit 1
fi
source "$__SHA_COMMON_DIR/vendor/sha/sha.bash"
# 选项/位置参数解析（sha.def / sha.parse）在新版里单独成文件；缺了它 `sha.parse` 就是 command not found
[ -f "$__SHA_COMMON_DIR/vendor/sha/sha_opt.bash" ] && source "$__SHA_COMMON_DIR/vendor/sha/sha_opt.bash"
# 新版选项引擎（bed317f 起）：`sha.def` 声明 + `sha.parse` 解析 ——
# 自动生成 usage、`-h` 单命令帮助、`-hh` 全树。
# 不 source 它的话 `sha.def` 未定义，各脚本只能退回手写 case 解析（check 就是这么写的）。
# shellcheck source=../vendor/sha_opt.bash
source "$__SHA_COMMON_DIR/vendor/sha/sha_opt.bash"
# 新 sha 引擎把所有函数名当命令：run 是跨脚本共用的 helper，必须排除注册
# （_sha_cmd_exclude 在每次 sha 调用时读取，集中改一处，16 个 sha.sh 零改动）。
# 约定：各脚本私有的 helper 一律 _ 前缀；需要对外暴露的才注册为命令。
_sha_cmd_exclude+=("run" "npx" "ensure_sync")
shopt -s expand_aliases  # bash默认不开启alias 扩展

# ── 依赖同步闸门（**唯一实现**：根 sha.sh 的 ensure-sync 与各包入口共用）──────────
# 判据 = scripts/check-sync.mjs（只读快检、毫秒级）：workspace 链接缺失/过期（如包改名后
# 残留的 `node_modules/@diy-agent/rpc`）、sync 印记落后、submodule 未 init；electron 二进制的
# dist/path.txt 缺失只提示不判定（由 sync-deps 的 ensure-electron 补）。
#   · 命中 → 默认自动 sync 后继续；`DIY_AUTO_SYNC=0` 改为报错停下
#   · **sync 自身不挂**（否则递归）；只挂 build/check/test/lab 一类入口
# 为什么收在一处（##536）：根 ensure-sync 与 apps/{diy-app,diy2}/sha.sh 的包级护栏曾各写一份
# → 策略不一致（根自动修、包只拦不修），于是「build 入口会自动补」对**直接进包目录**构建的人
# 是假话，同一件事在不同入口有两种待遇与两套文案。现在谁都不许内联这段判据：要挂闸门就调它。
# 为什么值得：包改名 / 加依赖后 node_modules 落后，症状是构建报**远离根因**的错，如
# `Rolldown failed to resolve import "@diy-agent/rpc/electron"`（人只会去翻代码，
# 不会想到比 package-lock.json 与 node_modules）。
ensure_sync() {
  local root="${__SHA_COMMON_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
  local check="$root/scripts/check-sync.mjs"
  [[ -f "$check" ]] || return 0
  node "$check" --quiet && return 0
  case "$(printf '%s' "${DIY_AUTO_SYNC:-1}" | tr '[:upper:]' '[:lower:]')" in
    0 | false | off | no)
      echo "${error}✗ node_modules 落后于 package-lock.json / 源树，且 DIY_AUTO_SYNC=0 关闭了自动同步 → 请手动跑：**根目录** ./sha.sh sync（包目录里它是空实现）${reset}" >&2
      return 1
      ;;
  esac
  # 走根入口而不是本进程调 sync-deps：包级 sha.sh 里没有 sync-deps（它的 sync() 是空实现），
  # 收口到根脚本能同时覆盖「从包目录起来」与「从根起来」两条路。
  # 用 `sync-deps` 而不是 `sync`：闸门只为修依赖，`sync` 还会跑 gen-models（联网拉快照）并把
  # 真配置（含 API key）投影进 run/<app>/<label> —— 构建不该顺手写数据根。
  # `DIY_HEAVY_LOCK=0`：父命令（build/check/test）已占着重活锁，而 sync-deps 也在持锁名单里，
  # 不关掉它就变成「子进程排父进程的队」→ 死锁（症状：build 一直卡在「排队：另一个 build 正在跑」）。
  echo "${warning}↑ 检测到 node_modules 落后 → 自动 sync 后继续（DIY_AUTO_SYNC=0 可关）${reset}" >&2
  DIY_HEAVY_LOCK=0 run "$root/sha.sh" sync-deps
  # 复检：check-sync 的判据比 sync 的 mtime 幂等短路**更严**（内容哈希 / 印记 / 残留链接），
  # 单靠 sync 的退出码可能「成功但没修好」→ 明确报错，别让人带着一条 warning 去猜。
  if ! node "$check" --quiet; then
    echo "${error}✗ 自动 sync 后仍不一致 → 上面列的就是没修掉的项，手动处理后重跑${reset}" >&2
    return 1
  fi
  echo "${info}✅ sync 完成${reset}" >&2
}
