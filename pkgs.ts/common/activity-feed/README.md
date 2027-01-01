# @diy-agent/activity-feed

全局活动流的串行推送泵（`pkgs.ts/common/activity-feed`，common 包群，业务无关）。

- `createActivityFeed({ computeFrame, onFrame? })` → `{ broadcast, attach, reset }`
- 同一时刻只算一份快照（合并计算期间的多次请求）；同帧不重复推同一 sink；
- 新订阅先登记 sink 再触发首帧（窗口期不漏）；reset 递增 epoch，丢弃在途旧结果。

原在 `apps/diy/server/activity-feed.ts`（Work #338 u4 搬到 common 包群）。
