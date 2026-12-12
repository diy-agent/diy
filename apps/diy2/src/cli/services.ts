// src/cli/services.ts —— 受管外部服务的命令行入口（##63）。
//
// 只做一件事：把 `../server/services` 的判据暴露成命令。**不在这里重算**端口/pid/健康 ——
// 那些判据的真源在 server/services.ts（应用启动时的自动拉起用的是同一份）。
//
// 为什么 CLI 不连实例：外部服务的寿命长于实例（dev 停了它还在收崩溃），
// 「实例没跑的时候也要能起停」是它的基本要求，所以直接读设备目录、直接收发信号。

import { z } from 'zod';
import { RpcSchema } from '@diy-agent/rpc';

import { autoStartServices, listServices, serviceLog, serviceStatus, startService, stopService } from '../../server/services';
import { join } from 'node:path';

function deviceHomeOf(home: string | undefined): string {
    const explicit = home?.trim();
    if (explicit !== undefined && explicit !== '') return explicit;
    return join(process.env['HOME'] ?? process.env['USERPROFILE'] ?? '.', '.diy2');
}

const StatusRow = z.object({
    name: z.string(),
    state: z.string(),
    desc: z.string(),
    port: z.number().nullable(),
    pid: z.number().nullable(),
    owned: z.boolean(),
    since: z.string().nullable(),
    message: z.string().nullable(),
    logFile: z.string(),
    autoStart: z.boolean(),
    stopWithApp: z.boolean(),
});

const homeOption = z.string().optional().cliOption({ placeholder: 'dir', desc: '设备根（缺省 ~/.diy2）' });

export const servicesApi = RpcSchema.group({
    children: {
        service: RpcSchema.group({
            desc: `受管外部服务（登记在 <设备根>/services/<name>/service.json）：起停 / 状态 / 日志
dev、lab 启动时会自动拉起 autoStart=true 的服务；服务是守护进程，不随实例退出而死`,
            children: {
                list: RpcSchema.unary({
                    alias: 'ls',
                    desc: '列出全部服务与状态（stopped / starting / running / failed / blocked）',
                    input: { home: homeOption },
                    output: z.object({ services: z.array(StatusRow) }),
                }),
                status: RpcSchema.unary({
                    desc: '看一个服务的状态（含 pid / 端口 / 上次退出的原因 / 日志路径）',
                    input: {
                        name: z.string().cliArg({ desc: '服务名' }),
                        home: homeOption,
                    },
                    output: z.object({ service: StatusRow.nullable() }),
                }),
                start: RpcSchema.unary({
                    desc: `起一个服务（幂等：已经在听就认领，端口被别人占着就报 blocked 不抢占）
--wait <ms>：等健康的时长（缺省用登记里的 startTimeoutMs）`,
                    input: {
                        name: z.string().cliArg({ desc: '服务名' }),
                        wait: z.number().optional().cliOption({ desc: '等健康的毫秒数' }),
                        home: homeOption,
                    },
                    output: z.object({ service: StatusRow }),
                }),
                stop: RpcSchema.unary({
                    desc: `停一个服务（SIGTERM 整组 → 等 → SIGKILL）
--force：停掉「不是本应用起的」那个（端口占用者），缺省拒绝`,
                    input: {
                        name: z.string().cliArg({ desc: '服务名' }),
                        force: z.boolean().default(false).cliOption({ desc: '允许停别人起的进程' }),
                        home: homeOption,
                    },
                    output: z.object({ service: StatusRow }),
                }),
                restart: RpcSchema.unary({
                    desc: '重起一个服务（stop 后 start）',
                    input: {
                        name: z.string().cliArg({ desc: '服务名' }),
                        home: homeOption,
                    },
                    output: z.object({ service: StatusRow }),
                }),
                logs: RpcSchema.unary({
                    desc: '服务日志尾巴（<服务目录>/run/service.log）',
                    input: {
                        name: z.string().cliArg({ desc: '服务名' }),
                        lines: z.number().default(40).cliOption({ desc: '取最后几行' }),
                        home: homeOption,
                    },
                    output: z.object({ name: z.string(), logFile: z.string(), text: z.string() }),
                }),
                autostart: RpcSchema.unary({
                    desc: '把所有 autoStart=true 的服务拉起来（应用启动时走的就是这一条）',
                    input: { home: homeOption },
                    output: z.object({ services: z.array(StatusRow) }),
                }),
            },
        }),
    },
});

export function servicesHandlers(): {
    service: {
        list: (req: { input: { home?: string } }) => Promise<{ services: z.infer<typeof StatusRow>[] }>;
        status: (req: { input: { name: string; home?: string } }) => Promise<{ service: z.infer<typeof StatusRow> | null }>;
        start: (req: { input: { name: string; wait?: number; home?: string } }) => Promise<{ service: z.infer<typeof StatusRow> }>;
        stop: (req: { input: { name: string; force: boolean; home?: string } }) => Promise<{ service: z.infer<typeof StatusRow> }>;
        restart: (req: { input: { name: string; home?: string } }) => Promise<{ service: z.infer<typeof StatusRow> }>;
        logs: (req: { input: { name: string; lines: number; home?: string } }) => Promise<{ name: string; logFile: string; text: string }>;
        autostart: (req: { input: { home?: string } }) => Promise<{ services: z.infer<typeof StatusRow>[] }>;
    };
} {
    const required = async (home: string, name: string) => {
        const status = await serviceStatus(home, name);
        if (status === null) throw new Error(`没有这个服务：${name}（登记文件 ${join(home, 'services', name, 'service.json')}）`);
        return status;
    };
    return {
        service: {
            list: async ({ input }) => ({ services: await listServices(deviceHomeOf(input.home)) }),
            status: async ({ input }) => ({ service: await serviceStatus(deviceHomeOf(input.home), input.name) }),
            start: async ({ input }) => ({
                service: await startService(deviceHomeOf(input.home), input.name, {
                    ...(input.wait === undefined ? {} : { waitMs: input.wait }),
                }),
            }),
            stop: async ({ input }) => ({
                service: await stopService(deviceHomeOf(input.home), input.name, { force: input.force }),
            }),
            restart: async ({ input }) => {
                const home = deviceHomeOf(input.home);
                await stopService(home, input.name, { force: true });
                return { service: await startService(home, input.name) };
            },
            logs: async ({ input }) => {
                const home = deviceHomeOf(input.home);
                const status = await required(home, input.name);
                return { name: input.name, logFile: status.logFile, text: await serviceLog(home, input.name, input.lines) };
            },
            autostart: async ({ input }) => ({ services: await autoStartServices(deviceHomeOf(input.home)) }),
        },
    };
}
