/**
 * before_tool_call 钩子的**执行**冒烟测试（2026-11-14）。
 *
 * ## 为什么要这个文件
 *
 * 私发修复加了 privateSendAllowedWxids 之后，线上报：
 *
 *     before_tool_call hook failed: tool=message
 *     error=ReferenceError: bridgeConfig is not defined
 *     message failed: Tool call blocked because before_tool_call hook failed
 *
 * 根因：往 registerWechatToolAuthBeforeHooks 的第二个 before_tool_call
 * （priority -10_000 那个）里塞了 bridgeConfig.privateSendAllowedWxids，
 * 但那个作用域里根本没有 bridgeConfig —— 它在另一个钩子里。
 *
 * private-send-allowed-wxids.test.ts 全部通过却抓不到，因为它直接调
 * normalizeWechatMessageToolCall / buildWechatMessageToolGroupTargetPatch，
 * 压根不经过钩子层。ReferenceError 只在执行整条钩子时才会炸。
 *
 * 教训：改钩子内部，就必须有一条真的注册钩子、真的触发它的测试。
 * 文本断言和单元级断言都测不出 ReferenceError。
 */

import { test } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";

import { registerWechatToolAuthBeforeHooks } from "../src/tool-auth-before-hook.js";
import { resolveWechatExtensionConfig } from "../src/config.js";

const RAW_CONFIG = JSON.parse(
    readFileSync("/home/rs/.openclaw/extensions/wechat/wechat.config.json", "utf8"),
);

const GROUP = "50540167809@chatroom";
const OWNER = "wxid_9uwska6u4yzm22";

/** 最小可用的插件 API 桩：收集钩子，供后面手动触发。 */
function createApiStub(cfg: any) {
    const hooks = new Map<string, Array<{ fn: Function; priority: number }>>();
    const api: any = {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        on(name: string, fn: Function, opts?: { priority?: number }) {
            const list = hooks.get(name) ?? [];
            list.push({ fn, priority: opts?.priority ?? 0 });
            hooks.set(name, list);
        },
        runtime: {
            config: { current: () => ({ wechat: RAW_CONFIG }) },
        },
        config: cfg,
    };
    return { api, hooks };
}

function ctxFor(chatType: "group" | "direct", from: string, senderId: string) {
    return {
        channel: "wechat",
        From: from,
        To: from,
        ThreadId: from,
        chatType,
        senderId,
        MessageSid: "msg-smoke",
    } as any;
}

async function runHook(name: string, event: any, ctx: any) {
    const cfg = resolveWechatExtensionConfig({ wechat: RAW_CONFIG }, console as any);
    const { api, hooks } = createApiStub(cfg);
    registerWechatToolAuthBeforeHooks({
        api,
        resolveWechatExtensionConfig,
        claimWechatToolAuthLogDedup: (() => true) as any,
        sendWechatToolAuthNotice: (async () => {}) as any,
    });
    const registered = hooks.get(name) ?? [];
    assert.ok(registered.length > 0, `${name} 应该注册了至少一个钩子`);
    // 按优先级依次执行，任一抛错即视为失败
    let last: unknown;
    for (const entry of registered) {
        last = await entry.fn(event, ctx);
    }
    return last;
}

// ── 核心：钩子能被调用且不抛 ReferenceError ─────────────


test("message 工具的 before_tool_call 不抛 ReferenceError（事故回归）", async () => {
    await assert.doesNotReject(
        runHook(
            "before_tool_call",
            {
                toolName: "message",
                params: {
                    action: "send",
                    channel: "wechat",
                    target: GROUP,
                    message: "冒烟测试",
                },
            },
            ctxFor("group", GROUP, OWNER),
        ),
        "钩子内部一旦引用未定义变量，这里必须失败",
    );
});

test("带媒体的 message 调用也不抛错", async () => {
    await assert.doesNotReject(
        runHook(
            "before_tool_call",
            {
                toolName: "message",
                params: {
                    action: "send",
                    channel: "wechat",
                    target: GROUP,
                    filePath: "/home/rs/.openclaw/workspace/downloads/x.webp",
                    message: "带图",
                },
            },
            ctxFor("group", GROUP, OWNER),
        ),
    );
});

test("私聊会话下的 message 调用也不抛错", async () => {
    await assert.doesNotReject(
        runHook(
            "before_tool_call",
            {
                toolName: "message",
                params: { action: "send", channel: "wechat", message: "私聊冒烟" },
            },
            ctxFor("direct", OWNER, OWNER),
        ),
    );
});

// ── 钩子确实读到了配置项 ───────────────────────────────


test("配置里的 privateSendAllowedWxids 能被钩子读到（不存在则为空数组）", () => {
    const cfg = resolveWechatExtensionConfig({ wechat: RAW_CONFIG }, console as any) as any;
    assert.ok(
        Array.isArray(cfg.privateSendAllowedWxids),
        "解析结果必须是数组，钩子才能安全传下去",
    );
});
