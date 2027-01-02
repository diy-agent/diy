// index-list.ts —— 全部迁移的**有序注册表**。
//
// 文件名不叫 index.ts：那个名给了包的公开出口（`./index.js`），
// 这里只是「有哪些迁移、什么顺序」这一件事。

import { migration as m01 } from './001-rename-bot-roles.js';
import { migration as m02 } from './002-rename-role-config.js';
import { migration as m03 } from './003-create-tables.js';
import { migration as m04 } from './004-entity-bots.js';
import { migration as m05 } from './005-deliveries-columns.js';
import { migration as m06 } from './006-session-log-seq.js';
import { migration as m07 } from './007-session-bot-column.js';
import { migration as m08 } from './008-bot-profile-columns.js';
import { migration as m09 } from './009-clear-placeholder-model.js';
import { migration as m10 } from './010-tasks-updated-at.js';
import { migration as m11 } from './011-task-units-parent.js';
import { migration as m12 } from './012-drop-unit-deps.js';
import { migration as m13 } from './013-legacy-rooms.js';
import { migration as m14 } from './014-fold-bots.js';
import { migration as m15 } from './015-legacy-journal.js';
import { migration as m16 } from './016-drop-legacy-room-model.js';
import { migration as m17 } from './017-prune-room-members.js';
import { migration as m18 } from './018-task-units-kind.js';
import { migration as m19 } from './019-drop-unit-step.js';
import { migration as m20 } from './020-turn-facts.js';
import { migration as m21 } from './021-offload-tool-outputs.js';
import { migration as m22 } from './022-item-id-index.js';
import { migration as m23 } from './023-tasks-pinned-at.js';
import { migration as m24 } from './024-session-storage.js';
import { migration as m25 } from './025-delivery-states.js';
import { migration as m26 } from './026-delivery-text.js';
import { migration as m27 } from './027-artifacts-table.js';
import { migration as m28 } from './028-bots-table.js';
import { migration as m29 } from './029-bot-id-semantics.js';
import { migration as m30 } from './030-drop-profile-domain.js';
import { migration as m31 } from './031-turn-cost.js';
import { migration as m32 } from './032-turn-pricing.js';
import { migration as m33 } from './033-turn-settlements.js';
import { migration as m34 } from './034-drop-primary-and-persona-ref.js';
import { migration as m35 } from './035-session-per-bot.js';
import { migration as m36 } from './036-artifact-title.js';
import { migration as m37 } from './037-unit-number.js';
import { migration as m38 } from './038-unit-id-to-number.js';
import { migration as m39 } from './039-workflow.js';
import { migration as m40 } from './040-workflow-units.js';
import { migration as m41 } from './041-workflow-speech.js';
import { migration as m42 } from './042-workflow-abilities.js';
import { migration as m43 } from './043-builtin-approval.js';
import { migration as m44 } from './044-workflow-status-words.js';
import { migration as m45 } from './045-step-run-input.js';
import { migration as m46 } from './046-room-status.js';
import { migration as m47 } from './047-workflow-title.js';
import { migration as m48 } from './048-workflow-brief.js';
import { migration as m49 } from './049-bot-model.js';
import { migration as m50 } from './050-flow-runs.js';
import { migration as m51 } from './051-drop-old-workflow.js';
import { migration as m52 } from './052-flow-state.js';
import { migration as m53 } from './053-flow-owner.js';
import { migration as m54 } from './054-turn-model.js';
import { migration as m55 } from './055-flow-drop-task-id.js';
import { migration as m56 } from './056-flow-specs.js';
import { migration as m57 } from './057-flow-run-spec-version.js';
import { migration as m58 } from './058-turn-retries.js';
import { migration as m59 } from './059-bots-soft-delete.js';
// 我的两条（##59）：重编号到 060 / 061 —— main 已经把 039～059 全部占走（workflow 系列）。
import { migration as m60 } from './060-task-project-required.js';
import { migration as m61 } from './061-task-status-two-states.js';
import { migration as m62 } from './062-conclusion-items.js';
import { migration as m63 } from './063-notify-into-items.js';
import { migration as m64 } from './064-drop-bot-profiles.js';
// 账本四连（##73）：main 已把 062～064 占走（conclusion / notify / drop-bot-profiles），
// 所以这一组顺延成 065～068 —— `id` 不变（版本表按 id 记，改名不影响已迁过的库）。
import { migration as m65 } from './065-unit-plan-checks.js';
import { migration as m66 } from './066-unit-requirement.js';
import { migration as m67 } from './067-unit-single-level.js';
import { migration as m68 } from './068-unit-focus-and-closed.js';
import { migration as m69 } from './069-unit-requirement-from-title.js';
import { migration as m70 } from './070-asks-into-events.js';
import { migration as m71 } from './071-drop-asks-table.js';
import { migration as m72 } from './072-deliveries-into-events.js';
// 账本：验收 → todo（2026-12-10 用户裁「合并成完成/取消两颗按钮，去掉 bot/人 两勾」）
import { migration as m73 } from './073-unit-todos.js';
import { migration as m74 } from './074-unit-review-notes.js';
// 并发落地的三条：075 events 房内序号（#841）/ 076 删 room_members（#844）/ 077 bot 身份行（#845）
import { migration as m75 } from './075-events-room-seq.js';
import { migration as m76 } from './076-drop-room-members.js';
import { migration as m77 } from './077-bot-identity.js';
import { migration as m78 } from './078-drop-unit-title-body.js';
import { migration as m79 } from './079-bot-parent.js';
import { migration as m80 } from './080-bot-state.js';
import { migration as m81 } from './081-bot-id-refs.js';
import { migration as m82 } from './082-read-rename.js';
import { migration as m83 } from './083-entry-message-id.js';
import { migration as m84 } from './084-entry-not-logged.js';
import { migration as m85 } from './085-entries-derived.js';
import { migration as m86 } from './086-drop-inbox.js';
import { migration as m87 } from './087-journal-kind.js';
import { migration as m88 } from './088-drop-bot-room-cursors.js';
import { migration as m89 } from './089-turns-table.js';
import { migration as m90 } from './090-asks-table.js';
import { migration as m91 } from './091-flow-single-bot.js';
import { migration as m92 } from './092-flow-room-id.js';
import { migration as m93 } from './093-drop-entities.js';
import { migration as m94 } from './094-journal-table.js';
import { migration as m95 } from './095-unit-events.js';
import { migration as m96 } from './096-drop-room-entries-v0.js';
import { migration as m97 } from './097-bot-messages.js';
import { migration as m98 } from './098-bot-session-state.js';
import { migration as m99 } from './099-drop-bots-created-at.js';
import { migration as m100 } from './100-bot-column.js';
import { migration as m101 } from './101-drop-legacy-tables.js';
// 2026-12-12 合并 main 时撞号：main 也发了 101，于是把本分支两条往后挪（id 不变，已迁的库不重放）
import { migration as m102 } from './102-unit-batch.js';
import { migration as m103 } from './103-batch-workpack.js';
import { migration as m104 } from './104-drop-task-focus.js';
import { migration as m105 } from './105-drop-unit-events.js';
// 2026-12-13 再撞一次：main 的 102-drop-orphan-items 与上面的 102 撞号，往后挪成 106（id 不变）
import { migration as m106 } from './106-drop-orphan-items.js';
import { migration as m107 } from './107-batch-notes.js';
import { migration as m108 } from './108-drop-unit-dead-columns.js';
import { migration as m109 } from './109-bots-for-flow-runs.js';
import { migration as m110 } from './110-origin-roomid-to-chatid.js';
import { migration as m111 } from './111-scope-room-to-public.js';
import { migration as m112 } from './112-bot-messages-meta-room-to-chat.js';
import { migration as m113 } from './113-drop-flow.js';
import { migration as m114 } from './114-bot-id-decouple.js';
import { migration as m115 } from './115-target-recipients.js';
import { migration as m116 } from './116-table-prefix.js';
import { migration as m117 } from './117-turn-requests.js';
import { migration as m118 } from './118-chat-entries-columns.js';
import { migration as m119 } from './119-batch-center.js';
import { migration as m120 } from './120-batch-partition.js';
import { migration as m121 } from './121-turn-request-facts.js';
import { migration as m122 } from './122-chat-column-naming.js';
import { migration as m123 } from './123-entry-seq-refs.js';
import { migration as m124 } from './124-index-and-context-usage.js';
import { migration as m125 } from './125-requirement-rename.js';
import { migration as m126 } from './126-context-state.js';
import { migration as m127 } from './127-turn-request-app-version.js';
import { migration as m128 } from './128-history-index.js';
import { migration as m129 } from './129-history-backfill-index.js';
import { migration as m130 } from './130-history-backfill-cleanup.js';
import { migration as m131 } from './131-agent-history-rename.js';
import { migration as m132 } from './132-drop-requirements-legacy.js';
import { migration as m133 } from './133-batch-derived-status.js';
import { migration as m134 } from './134-drop-task-fields.js';
import { migration as m135 } from './135-project-id-uuid.js';
import { migration as m136 } from './136-session-message-indexes.js';
import { migration as m137 } from './137-task-dir.js';
import { migration as m138 } from './138-turn-request-prefix-verdict.js';
import { migration as m139 } from './139-merge-batch-fields.js';
import { migration as m140 } from './140-context-compactions.js';
import { migration as m141 } from './141-drop-batch-memo.js';
import { migration as m142 } from './142-batch-flow.js';
import { migration as m143 } from './143-fts-contentless.js';
import { migration as m144 } from './144-task-flow.js';
import { migration as m145 } from './145-delegations.js';
import { migration as m146 } from './146-bot-entity-fields.js';
import { migration as m147 } from './147-workitem-rename.js';
import { migration as m148 } from './148-worker-leases.js';
import { migration as m149 } from './149-delegation-lease.js';
import { migration as m150 } from './150-task-bot-convergence.js';
import { migration as m151 } from './151-retire-batches.js';
import { migration as m152 } from './152-lease-work-level.js';
import { migration as m153 } from './153-legacy-work-migrate.js';
import { migration as m154 } from './154-delegation-review-state.js';
import { migration as m155 } from './155-model-account-id.js';
import { migration as m156 } from './156-agent-bots-root-dir.js';
import { migration as m157 } from './157-work-naming.js';
import { migration as m158 } from './158-turn-request-started-at.js';
import { migration as m159 } from './159-legacy-cleanup.js';
import { migration as m160 } from './160-agent-bot-approval-mode.js';
import { migration as m161 } from './161-workitem-priority.js';
import { migration as m162 } from './162-work-model-collapse.js';
import { migration as m163 } from './163-work-steps.js';
import { migration as m164 } from './164-work-archive-abandoned.js';
import { migration as m165 } from './165-drop-worker-session.js';
import { migration as m166 } from './166-work-journal-writer.js';
import { migration as m167 } from './167-project-number.js';
import { migration as m168 } from './168-watch-inbox.js';
import { migration as m169 } from './169-notices.js';
import { migration as m170 } from './170-work-type.js';
import { migration as m171 } from './171-turn-request-usage-meta.js';
import type { Migration } from './types.js';

/**
 * 全部迁移，**顺序 = 执行顺序**。
 *
 * 为什么手写数组、不用生成器（opencode 用 drizzle-kit 生成）：这里只有十几条，
 * 而且顺序本身承载语义（两条表改名必须赶在建表之前）—— 让它在代码里一眼看得见，
 * 比藏在时间戳文件名里更不容易出错。真要上百条时再上生成器。
 */
export const migrations: readonly Migration[] = [
    m01,
    m02,
    m03,
    m04,
    m05,
    m06,
    m07,
    m08,
    m09,
    m10,
    m11,
    m12,
    m13,
    m14,
    m15,
    m16,
    m17,
    m18,
    m19,
    m20,
    m21,
    m22,
    m23,
    m24,
    m25,
    m26,
    m27,
    m28,
    m29,
    m30,
    m31,
    m32,
    m33,
    m34,
    m35,
    m36,
    m37,
    m38,
    m39,
    m40,
    m41,
    m42,
    m43,
    m44,
    m45,
    m46,
    m47,
    m48,
    m49,
    m50,
    m51,
    m52,
    m53,
    m54,
    m55,
    m56,
    m57,
    m58,
    m59,
    m60,
    m61,
    m62,
    m63,
    m64,
    m65,
    m66,
    m67,
    m68,
    m69,
    m70,
    m71,
    m72,
    m73,
    m74,
    m75,
    m76,
    m77,
    m78,
    m79,
    m80,
    m81,
    m82,
    m83,
    m84,
    m85,
    m86,
    m87,
    m88,
    m89,
    m90,
    m91,
    m92,
    m93,
    m94,
    m95,
    m96,
    m97,
    m98,
    m99,
    m100,
    m101,
    m102,
    m103,
    m104,
    m105,
    m106,
    m107,
    m108,
    m109,
    m110,
    m111,
    m112,
    m113,
    m114,
    m115,
    m116,
    m117,
    m118,
    m119,
    m120,
    m121,
    m122,
    m123,
    m124,
    m125,
    m126,
    m127,
    m128,
    m129,
    m130,
    m131,
    m132,
    m133,
    m134,
    m135,
    m136,
    m137,
    m138,
    m139,
    m140,
    m141,
    m142,
    m143,
    m144,
    m145,
    m146,
    m147,
    m148,
    m149,
    m150,
    m151,
    m152,
    m153,
    m154,
    m155,
    m156,
    m157,
    m158,
    m159,
    m160,
    m161,
    m162,
    m163,
    m164,
    m165,
    m166,
    m167,
    m168,
    m169,
    m170,
    m171,
];

/** 迁移步骤清单（给迁移页画总进度条用：分母得先知道） */
export const MIGRATION_STEPS: ReadonlyArray<{ id: string; title: string }> = migrations.map((migration) => ({
    id: migration.id,
    title: migration.title,
}));
