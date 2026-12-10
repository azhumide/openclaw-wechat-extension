import { test } from "node:test";
import assert from "node:assert/strict";

import { buildWechatInboundContext } from "../src/inbound-context.ts";

const ALIAS = "azhumideo";
const WXID = "wxid_9uwska6u4yzm22";

function direct() {
    return buildWechatInboundContext({
        body: {
            from: ALIAS,
            fromName: "azhumide",
            senderId: WXID,
            senderName: "azhumide",
            content: "在吗",
            accountId: "default",
            msg_id: "msg-direct-1",
            isGroup: false,
            isMaster: true,
        },
        media: {},
    });
}

test("direct: ctx origin uses the stable wxid, not the delivery alias", () => {
    const inbound = direct();
    assert.equal(inbound.ctx.from, WXID);
    assert.equal(inbound.ctx.From, WXID);
    assert.equal(inbound.ctx.OriginatingTo, WXID);
    assert.equal(inbound.ctx.msg.from.id, WXID);
    assert.equal(inbound.from, WXID, "投递入口也应使用稳定 wxid");
});

test("direct: session key and human label stay correct", () => {
    const inbound = direct();
    assert.equal(inbound.sessionKey, `agent:main:wechat:direct:${WXID}`);
    assert.equal(inbound.ctx.conversationLabel, "azhumide");
    assert.equal(inbound.ctx.senderId, WXID);
});

test("group origin still uses the chatroom id", () => {
    const group = "50540167809@chatroom";
    const inbound = buildWechatInboundContext({
        body: {
            from: group,
            fromName: "测试群",
            senderId: WXID,
            senderName: "azhumide",
            content: "hi",
            accountId: "default",
            msg_id: "msg-group-1",
            isGroup: true,
            isMaster: true,
        },
        media: {},
    });
    assert.equal(inbound.ctx.from, group);
    assert.equal(inbound.ctx.OriginatingTo, group);
    assert.equal(inbound.ctx.senderId, WXID);
});
