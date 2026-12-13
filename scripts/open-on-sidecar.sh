#!/usr/bin/env bash
# open-on-sidecar.sh —— 打开一个 URL，并把浏览器窗口放到「非主屏」（优先 iPad 随航）。
#
# 为什么不是网页自己做的事：网页没有移动窗口的权限，窗口开在哪块屏只有启动器侧能定。
# 这条用 AppleScript 设窗口 bounds（Chrome / Safari 都支持；Chrome 优先）。
#
# 坐标：NSScreen 的原点在**左下**（AppKit），Chrome / Safari 的 bounds 原点在**左上** ——
# 这里换算好再给（y = 主屏高 − (ns_y + ns_h)），否则窗口会跑到屏幕外或主屏顶部上方。
#
# 找不到副屏（单屏）⇒ 不挪窗，只打开 URL。没有「控制浏览器」的自动化权限 ⇒ 同样降级。
#
# 用法：open-on-sidecar.sh <url>

set -uo pipefail

url=${1:-}
if [[ -z $url ]]; then
    echo "用法：open-on-sidecar.sh <url>" >&2
    exit 2
fi

# 屏幕几何 → 目标屏的 bounds（左上原点），形如 "1440,43,2464,811"
bounds=$(osascript -l JavaScript -e '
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
  [l, t, l + w, t + h].join(",");
}
' 2>/dev/null)

# 没副屏 / 读不到 ⇒ 只打开，不挪窗
if [[ -z ${bounds:-} ]]; then
    open "$url"
    exit 0
fi

# Chrome 优先：已开过同一个 URL 就复用那个窗口（lab 重启不会越开越多窗口）
if [[ -d "/Applications/Google Chrome.app" ]]; then
    if osascript - "$url" "$bounds" <<'APPLESCRIPT' >/dev/null 2>&1
on run argv
  set u to item 1 of argv
  set b to item 2 of argv
  set AppleScript's text item delimiters to ","
  set parts to text items of b
  set AppleScript's text item delimiters to ""
  set bl to {item 1 of parts as integer, item 2 of parts as integer, item 3 of parts as integer, item 4 of parts as integer}
  tell application "Google Chrome"
    set targetWindow to missing value
    repeat with w in windows
      repeat with t in tabs of w
        if URL of t starts with u then set targetWindow to w
      end repeat
    end repeat
    if targetWindow is missing value then
      set targetWindow to make new window
      set URL of active tab of targetWindow to u
    end if
    set bounds of targetWindow to bl
    activate
  end tell
end run
APPLESCRIPT
    then exit 0; fi
fi

# Safari 兜底
if osascript - "$url" "$bounds" <<'APPLESCRIPT' >/dev/null 2>&1
on run argv
  set u to item 1 of argv
  set b to item 2 of argv
  set AppleScript's text item delimiters to ","
  set parts to text items of b
  set AppleScript's text item delimiters to ""
  set bl to {item 1 of parts as integer, item 2 of parts as integer, item 3 of parts as integer, item 4 of parts as integer}
  tell application "Safari"
    set targetWindow to missing value
    repeat with w in windows
      repeat with t in tabs of w
        if URL of t starts with u then set targetWindow to w
      end repeat
    end repeat
    if targetWindow is missing value then
      make new document with properties {URL:u}
      set targetWindow to front window
    end if
    set bounds of targetWindow to bl
    activate
  end tell
end run
APPLESCRIPT
then exit 0; fi

# 都失败（多半是没给「控制浏览器」的自动化权限）⇒ 打开但不挪窗，别把它变成启动失败
open "$url"
