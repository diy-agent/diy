// errors.ts —— 模型层自己「能被人认出来」的错误类型。
//
// 为什么要有 class 而不只是文案：上层（agent/errors 的 errorFactsOf / friendlyError）要按
// **原因**分流 —— 未启用（去设置里点一下就能用）vs 目录里根本没有（要改配置 / 装快照）；
// 错卡也要靠字段画「启用」按钮与配置链接。
// message 是给人看的人话（随时会改），机器可读的事实（code / provider / model / reason）在属性上。

export type ModelUnavailableReason = 'disabled' | 'missing';

export class ModelUnavailableError extends Error {
    /** `model/disabled` = 被 config.yaml 的 filter 关了；`model/not-found` = 目录里根本没有 */
    readonly code: 'model/disabled' | 'model/not-found';
    readonly providerId: string;
    readonly modelId: string;
    readonly reason: ModelUnavailableReason;

    constructor(args: {
        readonly providerId: string;
        readonly modelId: string;
        readonly reason: ModelUnavailableReason;
        readonly message: string;
    }) {
        super(args.message);
        this.name = 'ModelUnavailableError';
        this.code = args.reason === 'disabled' ? 'model/disabled' : 'model/not-found';
        this.providerId = args.providerId;
        this.modelId = args.modelId;
        this.reason = args.reason;
    }
}
