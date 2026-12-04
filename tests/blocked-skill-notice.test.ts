/**
 * 拦截通知必须真的发得出去 —— 否则用户看到的是「机器人死了」。
 *
 * ## 事故（2026-11-07）
 *
 * 消息因误匹配被 short-circuit 拦下，配置里三个通知开关全是 false：
 *
 *   toolAuthNotifyBlocked   : false
 *   toolAuthNotifyInGroup   : false
 *   toolAuthNotifyInDirect  : false
 *
 * 于是 `shouldSendWechatToolAuthNotice` 两道门禁连着 return false，
 * notify 分支根本不执行 —— 群里一点动静都没有。用户的体感是
 * 「机器人没响应」，实际是被拦了且**没有告诉任何人**。
 *
 * 结论：拦截本身可以接受（权限策略），但**静默**不可接受。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { shouldSendWechatToolAuthNotice } from "../src/tool-auth-notice.js";

function cfg(overrides: Record<string, boolean> = {}) {
    return {
        toolAuthNotifyInGroup: false,
        toolAuthNotifyInDirect: false,
        toolAuthNotifyBlocked: false,
        toolAuthNotifyApprovalQueued: false,
        toolAuthNotifyApprovalResolved: false,
        ...overrides,
    } as any;
}

// ── 事故复现 ─────────────────────────────────────────────

test("事故配置：全关 + 群聊 + blocked = 静默", () => {
    const c = cfg();
    assert.equal(
        shouldSendWechatToolAuthNotice(c, { state: "blocked", chatType: "group" }),
        false,
        "全关时必须静默（这是当时的真实行为，留作对照）",
    );
});

test("两道门禁都要开：只开 notifyBlocked 仍不通知群", () => {
    const c = cfg({ toolAuthNotifyBlocked: true });
    assert.equal(
        shouldSendWechatToolAuthNotice(c, { state: "blocked", chatType: "group" }),
        false,
        "toolAuthNotifyInGroup 是前置门禁，单独开 notifyBlocked 无效",
    );
});

test("两道门禁都要开：只开 notifyInGroup 仍不通知", () => {
    const c = cfg({ toolAuthNotifyInGroup: true });
    assert.equal(
        shouldSendWechatToolAuthNotice(c, { state: "blocked", chatType: "group" }),
        false,
    );
});

// ── 修复后 ───────────────────────────────────────────────

test("两个开关都开，群聊拦截要通知", () => {
    const c = cfg({ toolAuthNotifyBlocked: true, toolAuthNotifyInGroup: true });
    assert.equal(
        shouldSendWechatToolAuthNotice(c, { state: "blocked", chatType: "group" }),
        true,
    );
});

test("私聊受独立开关控制", () => {
    const c = cfg({ toolAuthNotifyBlocked: true, toolAuthNotifyInGroup: true });
    assert.equal(
        shouldSendWechatToolAuthNotice(c, { state: "blocked", chatType: "direct" }),
        false,
        "私聊开关没开就不该往私聊发",
    );
    assert.equal(
        shouldSendWechatToolAuthNotice(
            cfg({ toolAuthNotifyBlocked: true, toolAuthNotifyInDirect: true }),
            { state: "blocked", chatType: "direct" },
        ),
        true,
    );
});

test("审批中/已拒绝用各自的开关", () => {
    const c = cfg({
        toolAuthNotifyInGroup: true,
        toolAuthNotifyApprovalQueued: true,
        toolAuthNotifyApprovalResolved: false,
    });
    assert.equal(shouldSendWechatToolAuthNotice(c, { state: "queued", chatType: "group" }), true);
    assert.equal(shouldSendWechatToolAuthNotice(c, { state: "deny", chatType: "group" }), false);
});

// ── 配置一致性 ───────────────────────────────────────────

test("插件直发通知保持关闭：回话交给模型", async () => {
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const here = dirname(fileURLToPath(import.meta.url));
    const raw = JSON.parse(readFileSync(join(here, "..", "wechat.config.json"), "utf8"));
    const flat = JSON.stringify(raw);

    // ★ 这些开关控制的是「插件自己发一条固定文案」。
    //   真正的修复是让消息走到模型、由模型自然回话（见 blocked-skill-degrade）。
    //   两者同时工作会产生两条回复：一条模板 + 一条模型，用户会看到重复。
    //   所以这里要求保持关闭。
    assert.match(
        flat,
        /"toolAuthNotifyBlocked"\s*:\s*false/,
        "toolAuthNotifyBlocked 应保持 false —— 回话交给模型，避免与模型回复重复",
    );
    assert.match(
        flat,
        /"toolAuthNotifyInGroup"\s*:\s*false/,
        "toolAuthNotifyInGroup 应保持 false，同上",
    );
});

test("即使通知全关，拦截也必须降级到模型（不依赖这两个开关）", async () => {
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const here = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(here, "..", "src", "blocked-skill-intent.ts"), "utf8");
    // agentNotice 必须在 shouldSendWechatToolAuthNotice 判断**之外**返回
    const noticeIdx = src.lastIndexOf("agentNotice: buildBlockedSkillAgentNotice");
    const gateIdx = src.indexOf("if (shouldSendWechatToolAuthNotice");
    assert.ok(noticeIdx > gateIdx, "agentNotice 应无条件返回，不受通知开关影响");
});

test("拦截文案能说明原因", async () => {
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const here = dirname(fileURLToPath(import.meta.url));
    const raw = JSON.parse(readFileSync(join(here, "..", "wechat.config.json"), "utf8"));
    const flat = JSON.stringify(raw);
    assert.match(flat, /toolAuthMessageBlocked/, "必须有拦截文案模板");
    assert.match(flat, /\{\{toolName\}\}/, "文案要带上被拦的是哪个 skill，否则用户无从判断");
});
