import { test } from "node:test";
import assert from "node:assert";

import { buildWechatMessageToolGroupTargetPatch } from "../src/message-tool.js";

const ALIAS = "azhumideo";
const WXID = "wxid_9uwska6u4yzm22";
const GROUP = "50540167809@chatroom";
const DIRECT_SESSION = `agent:main:wechat:direct:${WXID}`;

function patch(rawParams: Record<string, unknown>, ctx: Record<string, unknown> = {
    from: ALIAS,
    From: ALIAS,
    OriginatingTo: ALIAS,
    senderId: WXID,
    SenderId: WXID,
    chatType: "direct",
    ChatType: "direct",
}) {
    return buildWechatMessageToolGroupTargetPatch({
        rawParams,
        ctx,
        sessionKey: DIRECT_SESSION,
        senderId: WXID,
    });
}

test("direct: missing target falls back to the stable wxid, not the bridge alias", () => {
    const result = patch({ action: "send", message: "在吗" });
    assert.ok(result);
    assert.equal(result?.target, WXID, "回复必须落回 direct:wxid_...，不能新建 alias 会话");
    assert.equal(result?.reason, "missing-direct-target");
});

test("direct: alias target is canonicalized to the sender wxid", () => {
    const result = patch({ action: "send", target: ALIAS, message: "在吗" });
    assert.ok(result);
    assert.equal(result?.target, WXID);
    assert.equal(result?.previousTarget, ALIAS);
    assert.equal(result?.reason, "direct-alias-target");
});

test("direct: prefixed alias target is canonicalized too", () => {
    const result = patch({ action: "send", target: `user:${ALIAS}`, message: "在吗" });
    assert.ok(result);
    assert.equal(result?.target, WXID);
});

test("direct: explicit wxid target is left alone", () => {
    const result = patch({ action: "send", target: WXID, message: "在吗" });
    assert.equal(result, null, "明确的 wxid 目标不应被改写");
});

test("group: missing target still routes to the chatroom id", () => {
    const result = buildWechatMessageToolGroupTargetPatch({
        rawParams: { action: "send", message: "hi" },
        ctx: { from: GROUP, From: GROUP, chatType: "group", ChatType: "group" },
        sessionKey: `agent:main:wechat:group:${GROUP}`,
        senderId: WXID,
    });
    assert.ok(result);
    assert.equal(result?.target, GROUP);
    assert.equal(result?.reason, "missing-target");
});
