// checksums.generated.ts —— 迁移文件指纹表（**生成物，别手改**）。
//
// 生成：`node scripts/gen-migration-checksums.mjs`（改了任何迁移文件都要重跑；护栏会拦）
// 用途：迁移跑过之后，指纹记进 schema_migrations；启动时比对 —— 文件被改过就告警，
//       因为已跑过的迁移**不会被重放**，改它等于没改。判据见 scripts/lib/migration-checksums.mjs。

export const MIGRATION_CHECKSUMS: Readonly<Record<string, string>> = {
    'artifact-title': '9c86f97d50b0c762', /* 036-artifact-title.ts */
    'artifacts-table': 'c97c25c853cbccfe', /* 027-artifacts-table.ts */
    'asks-into-events': '3ae73b50cf054720', /* 070-asks-into-events.ts */
    'bot-id-semantics': 'ddcd0339e8653290', /* 029-bot-id-semantics.ts */
    'bot-model': 'c944328608885bcb', /* 049-bot-model.ts */
    'bot-profile-columns': 'c190c93dfb012553', /* 008-bot-profile-columns.ts */
    'bots-soft-delete': 'bf7d34ebbcbca30f', /* 059-bots-soft-delete.ts */
    'bots-table': 'ce8712357fd2a713', /* 028-bots-table.ts */
    'builtin-approval': '4f219882341e8b36', /* 043-builtin-approval.ts */
    'c1': '30868446ff5d0951', /* 065-unit-plan-checks.ts */
    'clear-placeholder-model': '598dbd66f5b15020', /* 009-clear-placeholder-model.ts */
    'conclusion-items': '16181f24dbd024dc', /* 062-conclusion-items.ts */
    'create-tables': '3c5321fb86a9185e', /* 003-create-tables.ts */
    'deliveries-columns': '20fc1ee68ead9a32', /* 005-deliveries-columns.ts */
    'delivery-states': '5c039d23214a4bc9', /* 025-delivery-states.ts */
    'delivery-text': '24364cd872d248a9', /* 026-delivery-text.ts */
    'drop-bot-profiles': 'ca53f7e470555739', /* 064-drop-bot-profiles.ts */
    'drop-legacy-room-model': 'ef9574bee9dfa08e', /* 016-drop-legacy-room-model.ts */
    'drop-old-workflow': '4ac9fc89c7f232b8', /* 051-drop-old-workflow.ts */
    'drop-primary-and-persona-ref': 'c4346d505be65721', /* 034-drop-primary-and-persona-ref.ts */
    'drop-profile-domain': 'b51d39c46a03ac0b', /* 030-drop-profile-domain.ts */
    'drop-unit-deps': 'a97cc4421d67ad3e', /* 012-drop-unit-deps.ts */
    'drop-unit-step': '383e1b26dabdd330', /* 019-drop-unit-step.ts */
    'entity-bots-to-room-members': 'aa45d26a87b4c0cf', /* 004-entity-bots.ts */
    'flow-drop-task-id': '982b46dbb83ed92c', /* 055-flow-drop-task-id.ts */
    'flow-owner': '7bc0367c8c6e9900', /* 053-flow-owner.ts */
    'flow-runs': 'd20a073cc83705b3', /* 050-flow-runs.ts */
    'flow-runs-spec-version': 'cda2a6a20a1d426c', /* 057-flow-run-spec-version.ts */
    'flow-specs': '1ca814e782130a19', /* 056-flow-specs.ts */
    'flow-state': '30fafddbb4135011', /* 052-flow-state.ts */
    'fold-bots': 'c2da4d530e84a40c', /* 014-fold-bots.ts */
    'item-id-index': '292d6b8b220832dc', /* 022-item-id-index.ts */
    'legacy-journal': '7d3603fb5ed0f719', /* 015-legacy-journal.ts */
    'legacy-rooms': 'ee709fb164247179', /* 013-legacy-rooms.ts */
    'notify-into-items': 'e1a84ef0deafccd8', /* 063-notify-into-items.ts */
    'offload-tool-outputs': '351bacd7c29e61ca', /* 021-offload-tool-outputs.ts */
    'prune-room-members': 'f970af56931a4946', /* 017-prune-room-members.ts */
    'rename-bot-roles': '679c2b0890f189a3', /* 001-rename-bot-roles.ts */
    'rename-role-config': '47eff0e2027425ab', /* 002-rename-role-config.ts */
    'room-status': 'c148fc7d05d9da5d', /* 046-room-status.ts */
    'session-bot-column': 'b5dd28d2fef08c94', /* 007-session-bot-column.ts */
    'session-log-seq': '36b84280f5c2d270', /* 006-session-log-seq.ts */
    'session-per-bot': 'b7a92130843d37e4', /* 035-session-per-bot.ts */
    'session-storage': 'f68da89bcb555497', /* 024-session-storage.ts */
    'step-run-input': 'bf326cb1eb6198dd', /* 045-step-run-input.ts */
    'task-project-required': 'ca495e1f4c00a247', /* 060-task-project-required.ts */
    'task-status-two-states': '82f0a40a8f7332d5', /* 061-task-status-two-states.ts */
    'task-units-kind': 'e697d0ea1d3cfc9d', /* 018-task-units-kind.ts */
    'task-units-parent': '81bbcde0e6a6c803', /* 011-task-units-parent.ts */
    'tasks-pinned-at': '35ac03f301c8ebc9', /* 023-tasks-pinned-at.ts */
    'tasks-updated-at': 'e6175f278d22dfe8', /* 010-tasks-updated-at.ts */
    'turn-cost': '36bbf844c2e1666c', /* 031-turn-cost.ts */
    'turn-facts': '5698b3a26142b33c', /* 020-turn-facts.ts */
    'turn-model': '6043007339b9814e', /* 054-turn-model.ts */
    'turn-pricing': 'b5d056c240e556d3', /* 032-turn-pricing.ts */
    'turn-retries': '0712351d686e6776', /* 058-turn-retries.ts */
    'turn-settlements': '73efebec96546c6e', /* 033-turn-settlements.ts */
    'unit-focus-and-closed': '8912e4ee70940785', /* 068-unit-focus-and-closed.ts */
    'unit-id-to-number': '6cfd4da747fd2d62', /* 038-unit-id-to-number.ts */
    'unit-number': 'd198949fefa89fe7', /* 037-unit-number.ts */
    'unit-requirement': 'f0b2f3384072f667', /* 066-unit-requirement.ts */
    'unit-requirement-from-title': 'caac1006c069067a', /* 069-unit-requirement-from-title.ts */
    'unit-single-level': '00bfe8f57df19dc5', /* 067-unit-single-level.ts */
    'workflow': '54045aacdefec553', /* 039-workflow.ts */
    'workflow-abilities': '9b40b19e34753169', /* 042-workflow-abilities.ts */
    'workflow-brief': '02ca2198527842b3', /* 048-workflow-brief.ts */
    'workflow-speech': '51461ec20dd586a0', /* 041-workflow-speech.ts */
    'workflow-status-words': 'e769cf33124bfc3a', /* 044-workflow-status-words.ts */
    'workflow-title': 'e55346d563821657', /* 047-workflow-title.ts */
    'workflow-units': 'ea169dcf58750af1', /* 040-workflow-units.ts */
};
