/**
 * 群聊里叫机器人「私聊转发」给别人（2026-11-14）。
 *
 * ## 事故
 *
 * 主人在群里说「画只猫私发给你主人」，机器人画好了，图却发到群里。日志：
 *
 *     [WeChat] Auto-routing message tool to current conversation
 *              target=50540167809@chatroom reason=group-media-same-conversation
 *
 * 主人号也一样失败，所以跟工具权限（toolAuthBypassWxids）无关。
 *
 * ## 根因
 *
 * buildWechatMessageToolGroupTargetPatch 里有三条硬规则，会把用户明确指定的
 * target 无条件覆写成「当前会话」：
 *
 *   1. target === 发送者自己        → sender-direct-target
 *   2. target 以 wxid_ 开头         → wxid-direct-target
 *   3. 本次调用带媒体               → group-media-same-conversation
 *
 * 第 2、3 条本意是「别让媒体乱飞」，但用户点名私发时也照打回群。
 *
 * ## 修法
 *
 * 新增配置 privateSendAllowedWxids：
 *   留空  = 不限制，群里任何人都可以叫它私发（用户要求的默认行为）
 *   填了  = 只有名单内的人发话才尊重 target，其他人照旧回落
 */

import { test } from "node:test";
import assert from "node:assert";

import { buildWechatMessageToolGroupTargetPatch } from "../src/message-tool.js";

const GROUP = "50540167809@chatroom";
const OWNER = "wxid_9uwska6u4yzm22";
const OTHER = "wxid_62fiham2pn7521";
const CTX = { From: GROUP, ThreadId: GROUP } as any;

function patch(params: {
    rawParams: Record<string, unknown>;
    senderId?: string;
    privateSendAllowedWxids?: string[];
}) {
    return buildWechatMessageToolGroupTargetPatch({
        rawParams: params.rawParams,
        ctx: CTX,
        sessionKey: `agent:main:wechat:group:${GROUP}`,
        senderId: params.senderId,
        privateSendAllowedWxids: params.privateSendAllowedWxids,
    });
}

const MEDIA_SEND = {
    action: "send",
    target: OWNER,
    filePath: "/home/rs/.openclaw/workspace/downloads/cat.webp",
    message: "猫咪图",
};

const TEXT_SEND = {
    action: "send",
    target: OTHER,
    message: "你好",
};

// ── 默认（留空 = 任何人可私发）────────────────────────────


test("白名单留空：带媒体私发给别人，target 不被覆写（事故原场景）", () => {
    const result = patch({ rawParams: MEDIA_SEND, senderId: OWNER, privateSendAllowedWxids: [] });
    assert.equal(result, null, "明确指定 target 就不该回落，图能私发出去");
});

test("白名单留空：任何人在群里都能叫它私发", () => {
    for (const who of [OWNER, OTHER, "wxid_anyone123"]) {
        const result = patch({ rawParams: MEDIA_SEND, senderId: who, privateSendAllowedWxids: [] });
        assert.equal(result, null, `${who} 应该也能私发`);
    }
});

test("白名单留空：私发给发送者自己（target === senderId）放行", () => {
    const result = patch({
        rawParams: { action: "send", target: OTHER, filePath: "/x/y.webp", message: "hi" },
        senderId: OTHER,
        privateSendAllowedWxids: [],
    });
    assert.equal(result, null, "用户说私发给我自己，就该发给自己，不是打回群");
});

test("白名单留空：纯文字私发也放行", () => {
    const result = patch({ rawParams: TEXT_SEND, senderId: OWNER, privateSendAllowedWxids: [] });
    assert.equal(result, null);
});

test("白名单留空：私发到另一个群放行", () => {
    const result = patch({
        rawParams: { action: "send", target: "56816294015@chatroom", message: "跨群" },
        senderId: OWNER,
        privateSendAllowedWxids: [],
    });
    assert.equal(result, null);
});

// ── 配置了白名单 = 只有名单内的人 ────────────────────────


test("配了白名单：名单外的人想私发，仍被拉回当前群", () => {
    const result = patch({ rawParams: MEDIA_SEND, senderId: OTHER, privateSendAllowedWxids: [OWNER] });
    assert.ok(result, "名单外的人不该能私发");
    assert.equal(result?.target, GROUP);
    assert.equal(result?.previousTarget, OWNER);
});

test("配了白名单：名单内的人想私发，放行", () => {
    const result = patch({ rawParams: MEDIA_SEND, senderId: OWNER, privateSendAllowedWxids: [OWNER] });
    assert.equal(result, null);
});

test("配了白名单：大小写与空白不影响匹配", () => {
    const result = patch({
        rawParams: MEDIA_SEND,
        senderId: OWNER,
        privateSendAllowedWxids: [`  ${OWNER.toUpperCase()}  `],
    });
    assert.equal(result, null);
});

// ── 边界：不能把消息丢掉 ───────────────────────────────


test("没给 target：仍然回落到当前群（防止消息发不出去）", () => {
    const result = patch({
        rawParams: { action: "send", message: "只说一句话" },
        senderId: OWNER,
        privateSendAllowedWxids: [],
    });
    assert.ok(result);
    assert.equal(result?.target, GROUP);
    assert.equal(result?.reason, "missing-target");
});

test("target 就是当前群：不做任何改动", () => {
    const result = patch({
        rawParams: { action: "send", target: GROUP, message: "在群里说话" },
        senderId: OWNER,
        privateSendAllowedWxids: [],
    });
    assert.equal(result, null);
});

test("非 send 动作（如 list）不参与改写", () => {
    const result = patch({
        rawParams: { action: "list" },
        senderId: OWNER,
        privateSendAllowedWxids: [],
    });
    assert.equal(result, null);
});
