#!/usr/bin/env bash
# open-on-sidecar.sh —— 在「非主屏」（优先 iPad 随航）用**独立的** Chrome 窗口打开一个 URL。
#
# 为什么不是网页自己做的事：网页没有移动窗口的权限，窗口开在哪块屏只有启动器侧能定。
#
# 为什么不复用用户主 Chrome：复用会挤进主屏窗口、抢焦点、干扰正在用浏览器的人；
# 用 AppleScript 驱动主 Chrome 还会超时（-1712，2026-12-22 实测）。
# 所以这里起一个专属 user-data-dir 的普通 Chrome 窗口（--new-window，带地址栏/标签页），
# 窗口落到副屏；开完再把光标与焦点还给原来的位置（光标先 CGWarp 到副屏让新窗进副屏 Space）。
#
# 坐标：NSScreen 的原点在**左下**（AppKit），Chrome --window-position 原点在**左上** ——
# 这里换算好再给（y = 主屏高 − (ns_y + ns_h)），否则窗口会跑到屏幕外或主屏顶部上方。
# 窗口高度恰好等于屏高会被 macOS 判为「出生即已 zoom」（老 window.ts 的 ZOOM_INSET=48）⇒ 高度内缩；
# 宽度**不**内缩：掉到 Tailwind lg 断点（1024）以下会让侧栏布局失效。
#
# 判断顺序：
#   · 非 macOS（Windows / Git Bash / Linux）⇒ 不碰 osascript，按本平台普通方式打开，绝不报错卡住
#   · macOS 单屏（没有副屏 / 随航）⇒ 退回系统默认浏览器 `open`
#   · macOS 有副屏 ⇒ 独立 Chrome 窗口落到副屏；没有 Chrome ⇒ 退回系统默认浏览器
#
# 用法：open-on-sidecar.sh <url>

set -uo pipefail

url=${1:-}
if [[ -z $url ]]; then
    echo "用法：open-on-sidecar.sh <url>" >&2
    exit 2
fi

# 非 macOS：这里的 osascript / `open` 都不可用 —— 直接走本平台普通打开，不能报错把流程带崩
# （Windows 上可能是 Git Bash 调 sha.sh dev；Linux 同理）
case "$(uname -s)" in
Darwin) ;;
MINGW* | MSYS* | CYGWIN*)
    cmd.exe //c start "" "$url" >/dev/null 2>&1 || true
    exit 0
    ;;
*)
    xdg-open "$url" >/dev/null 2>&1 || true
    exit 0
    ;;
esac

PROFILE="${DIY2_SIDECAR_PROFILE:-$HOME/Library/Caches/diy2/sidecar-chrome}"

# 屏幕几何 → "x,y,w,h"（左上原点，高度已内缩）；找不到副屏输出空
geometry=$(osascript -l JavaScript -e '
ObjC.import("AppKit");
const screens = $.NSScreen.screens;
const mainH = screens.objectAtIndex(0).frame.size.height;
let target = null;
for (let i = 1; i < screens.count; i += 1) {
  const s = screens.objectAtIndex(i);
  const name = (ObjC.unwrap(s.localizedName) || "").toLowerCase();
  if (name.includes("随航") || name.includes("sidecar")) { target = s; break; }
}
if (!target && screens.count > 1) target = screens.objectAtIndex(1);
if (!target) "";
else {
  const f = target.frame;
  const l = Math.round(f.origin.x);
  const w = Math.round(f.size.width);
  const h = Math.round(f.size.height);
  const t = Math.round(mainH - (f.origin.y + h));
  const inset = 48;
  const winH = Math.max(320, h - inset);
  const winY = t + Math.max(0, Math.floor((h - winH) / 2));
  [l, winY, w, winH].join(",");
}
' 2>/dev/null || true)

# 没有副屏 / 没有 Chrome ⇒ 退回系统默认浏览器
if [[ -z ${geometry:-} || ! -d "/Applications/Google Chrome.app" ]]; then
    open "$url"
    exit 0
fi

# 记下鼠标位置（CG 左上原点）与当前前台 app：开完都还回去
mouse=$(osascript -l JavaScript -e '
ObjC.import("AppKit");
const p = $.NSEvent.mouseLocation;
const mainH = $.NSScreen.screens.objectAtIndex(0).frame.size.height;
[Math.round(p.x), Math.round(mainH - p.y)].join(",");
' 2>/dev/null || true)
front_pid=$(osascript -l JavaScript -e '
ObjC.import("AppKit");
$.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
' 2>/dev/null || true)

# 副屏上已有窗口的 id（用来判断新窗口什么时候真的出现在屏上）
onscreen_ids=$(osascript -l JavaScript -e '
ObjC.import("Foundation");
ObjC.bindFunction("CGWindowListCopyWindowInfo", ["id", ["uint32", "uint32"]]);
function run() {
  const arr = $.CGWindowListCopyWindowInfo(1, 0);
  const n = Number(arr.count);
  const ids = [];
  for (let i = 0; i < n; i++) {
    const w = arr.objectAtIndex(i);
    if (ObjC.unwrap(w.objectForKey("kCGWindowOwnerName")) !== "Google Chrome") continue;
    ids.push(Number(w.objectForKey("kCGWindowNumber").js));
  }
  return ids.join(",");
}
' 2>/dev/null || true)

# 已有同一独立 profile 的实例：先关掉再开（lab 重启后页面要刷新，也避免窗口越开越多）
old_pid=$(ps -axww -o pid=,command= | awk -v p="--user-data-dir=$PROFILE" '$0 ~ /Contents\/MacOS\/Google Chrome --/ && index($0, p) {print $1; exit}')
if [[ -n ${old_pid:-} ]]; then
    kill -TERM "$old_pid" 2>/dev/null || true
    for _ in $(seq 1 30); do
        kill -0 "$old_pid" 2>/dev/null || break
        sleep 0.1
    done
    kill -0 "$old_pid" 2>/dev/null && kill -KILL "$old_pid" 2>/dev/null || true
fi

mkdir -p "$PROFILE"
args=(
    "--user-data-dir=$PROFILE"
    --no-first-run
    --no-default-browser-check
    --new-window
    "$url"
)
gx= gy= gw= gh=
if [[ -n $geometry ]]; then
    IFS=, read -r gx gy gw gh <<< "$geometry"
    args+=("--window-position=$gx,$gy" "--window-size=$gw,$gh")
    # 光标先挪到副屏：macOS 按光标所在屏决定新窗口落进哪个 Space
    cx=$(( gx + gw / 2 ))
    cy=$(( gy + gh / 2 ))
    osascript -l JavaScript -e '
ObjC.import("CoreGraphics");
$.CGWarpMouseCursorPosition($.CGPointMake(Number(argv[0]), Number(argv[1])));
function run(argv) {}
' "$cx" "$cy" >/dev/null 2>&1 || true
    sleep 0.25
fi

# open -na：走 LaunchServices 起（直接跑二进制会把窗口落到主屏 Space）；
# -g：请求不激活（但 Chrome 仍可能抢焦点，下面再还）
open -g -na "Google Chrome" --args "${args[@]}"

# 新窗口真的上屏（或最多等 5s）再把光标还回去
for _ in $(seq 1 50); do
    if [[ -n $gx ]]; then
        seen=$(osascript -l JavaScript -e '
ObjC.import("Foundation");
ObjC.bindFunction("CGWindowListCopyWindowInfo", ["id", ["uint32", "uint32"]]);
function run(argv) {
  const before = new Set((argv[0] || "").split(",").filter(Boolean).map(Number));
  const gx = Number(argv[1]), gw = Number(argv[2]);
  const arr = $.CGWindowListCopyWindowInfo(1, 0);
  const n = Number(arr.count);
  for (let i = 0; i < n; i++) {
    const w = arr.objectAtIndex(i);
    if (ObjC.unwrap(w.objectForKey("kCGWindowOwnerName")) !== "Google Chrome") continue;
    const id = Number(w.objectForKey("kCGWindowNumber").js);
    if (before.has(id)) continue;
    const b = ObjC.deepUnwrap(w.objectForKey("kCGWindowBounds"));
    if (Math.abs(b.X - gx) <= 4 && Math.abs(b.Width - gw) <= 4) return "1";
  }
  return "0";
}
' "$onscreen_ids" "$gx" "$gw" 2>/dev/null || echo 0)
        [[ $seen == 1 ]] && break
    else
        sleep 0.5
        break
    fi
    sleep 0.1
done

if [[ -n $mouse ]]; then
    IFS=, read -r mx my <<< "$mouse"
    osascript -l JavaScript -e '
ObjC.import("CoreGraphics");
function run(argv) {
  $.CGWarpMouseCursorPosition($.CGPointMake(Number(argv[0]), Number(argv[1])));
}
' "$mx" "$my" >/dev/null 2>&1 || true
fi

# 焦点还给原 app：等 Chrome 抢走（首次启动可能 1~2s），再 activate 回去
if [[ -n ${front_pid:-} && $front_pid =~ ^[0-9]+$ && $front_pid -gt 0 ]]; then
    for _ in $(seq 1 40); do
        cur=$(osascript -l JavaScript -e '
ObjC.import("AppKit");
$.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
' 2>/dev/null || true)
        [[ -n $cur && $cur != "$front_pid" ]] && break
        sleep 0.1
    done
    sleep 0.25
    osascript -l JavaScript -e '
ObjC.import("AppKit");
function run(argv) {
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(argv[0]));
  if (!app) return "0";
  return String(app.activateWithOptions(2));
}
' "$front_pid" >/dev/null 2>&1 || true
fi
