import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import {
    buildAvatarUrl,
    clearWechatAvatarCache,
    signAvatarUrl,
    wechatAvatarCacheSize,
} from "../src/avatar-resolver.js";

const WXID = "wxid_9uwska6u4yzm22";
const TOKEN = "bridge-media-token-xyz";

test("头像签名与桥接端（Python HMAC）逐字节一致", () => {
    // Ground truth captured from the aibot route with the same inputs:
    //   _avatar_signature("wxid_9uwska6u4yzm22", 1795000000, "test-token-123")
    // JS and Python must produce the identical hex digest; a drift here means
    // every avatar request 403s.
    const actual = signAvatarUrl("wxid_9uwska6u4yzm22", 1795000000, "test-token-123");
    const manual = createHmac("sha256", "test-token-123")
        .update("avatar:wxid_9uwska6u4yzm22:1795000000")
        .digest("hex");
    assert.equal(actual, manual);
    assert.equal(actual.length, 64);
    // Pinned cross-language value (see tests note in SKILL reference).
    assert.equal(
        actual,
        "d1c0572385b329486f8b74ae3bf39e6a93f06832db292ed346a845828c3b23b7",
    );
});

test("签名载荷格式与桥接侧一致：avatar:<wxid>:<expires>", () => {
    const sig = signAvatarUrl(WXID, 1795000000, TOKEN);
    const manual = createHmac("sha256", TOKEN)
        .update("avatar:wxid_9uwska6u4yzm22:1795000000")
        .digest("hex");
    assert.equal(sig, manual);
});

test("不同 wxid 得到不同签名（签名确实绑定身份）", () => {
    const a = signAvatarUrl(WXID, 1795000000, TOKEN);
    const b = signAvatarUrl("wxid_someoneelse", 1795000000, TOKEN);
    assert.notEqual(a, b);
});

test("不同有效期得到不同签名（防改写过期时间）", () => {
    const a = signAvatarUrl(WXID, 1795000000, TOKEN);
    const b = signAvatarUrl(WXID, 1795000100, TOKEN);
    assert.notEqual(a, b);
});

test("buildAvatarUrl 生成可解析的完整地址", () => {
    const nowSeconds = 1794998000;
    const url = buildAvatarUrl({
        bridgeBaseUrl: "http://10.10.10.80:9090",
        token: TOKEN,
        wxid: WXID,
        now: nowSeconds * 1000,
    });
    const parsed = new URL(url);
    assert.equal(parsed.origin, "http://10.10.10.80:9090");
    assert.equal(parsed.pathname, `/api/contacts/avatar/${WXID}`);
    const expires = Number(parsed.searchParams.get("expires"));
    // expires = now + AVATAR_TTL_SECONDS (30 min), asserted exactly rather than
    // against a loosely-guessed bound.
    assert.equal(expires, nowSeconds + 1800);
    assert.equal(
        parsed.searchParams.get("sig"),
        signAvatarUrl(WXID, expires, TOKEN),
    );
});

test("baseUrl 末尾斜杠不会产生双斜杠", () => {
    const url = buildAvatarUrl({
        bridgeBaseUrl: "http://10.10.10.80:9090///",
        token: TOKEN,
        wxid: WXID,
    });
    assert.ok(url.startsWith("http://10.10.10.80:9090/api/contacts/avatar/"));
    assert.ok(!url.includes("9090//api"));
});

test("缓存可清空且初始为空", () => {
    clearWechatAvatarCache();
    assert.equal(wechatAvatarCacheSize(), 0);
});

test("wxid 缺 token 时不发请求（配置不全静默降级）", async () => {
    const { resolveWechatConversationAvatar } = await import("../src/avatar-resolver.js");
    const result = await resolveWechatConversationAvatar({
        wxid: WXID,
        config: { bridgeBaseUrl: "http://127.0.0.1:9", avatarToken: "" },
    });
    assert.equal(result, undefined);
});

test("baseUrl 缺失时不发请求", async () => {
    const { resolveWechatConversationAvatar } = await import("../src/avatar-resolver.js");
    const result = await resolveWechatConversationAvatar({
        wxid: WXID,
        config: { bridgeBaseUrl: "", avatarToken: TOKEN },
    });
    assert.equal(result, undefined);
});

test("非 wxid 输入（群 id）不调用头像接口", async () => {
    const { resolveWechatConversationAvatar } = await import("../src/avatar-resolver.js");
    const result = await resolveWechatConversationAvatar({
        wxid: "56816294015@chatroom",
        config: { bridgeBaseUrl: "http://127.0.0.1:9", avatarToken: TOKEN },
    });
    // Empty wxid path is rejected before any network call.
    assert.equal(result, undefined);
});
