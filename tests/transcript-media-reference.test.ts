/**
 * Transcript media-reference contract for inbound WeChat messages.
 *
 * The bridge serves media from signed URLs (`?expires=…&sig=…`). The transcript
 * writer redacts secret-shaped query values before persisting, so a signed URL
 * reaches storage as `sig=***` while the replayed candidate still carries the
 * original hex. The idempotency comparator is a strict deep-equal, so the two
 * shapes conflict and the attachment message is dropped.
 *
 * Invariant pinned here: only the durable core-store URI (`media://inbound/…`)
 * may reach transcript facts. The signed bridge URL must never appear in them.
 *
 * NOTES on the shapes involved (both bitten by these in review):
 *   - buildWechatInboundContext returns a wrapper; the message object lives
 *     under `.ctx`.
 *   - The resolution carries two distinct fields: `mediaPath` (the resolved
 *     local file) and `path` (the ORIGINAL bridge reference, which is the
 *     signed URL for remote media). Only `path` can leak into the transcript.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildWechatInboundContext } from "../src/inbound-context.ts";

const SIGNED_URL =
    "http://10.10.10.80:9090/api/bridge-media/mjE2rQiWzG5244k88hnN4t0OQWuyY0Vm/feeb451b.jpg?expires=1793087565&sig=8895d8aa11bb22cc33dd44ee55ff66aa";

function build(media: Record<string, unknown>, bodyMedia?: Record<string, unknown>) {
    const result = buildWechatInboundContext({
        body: {
            media: bodyMedia,
            from: "56816294015@chatroom",
            fromName: "OpenClaw虾友1群",
            content: "这是什么？",
            accountId: "default",
            msg_id: "msg-test-1",
            isGroup: true,
            isMaster: true,
        },
        media: media as any,
    });
    return (result as any).ctx;
}

test("签名 bridge URL 绝不进入 transcript 事实", () => {
    const ctx = build(
        {
            mediaPath: "/home/rs/.openclaw/workspace/downloads/feeb451b.jpg",
            mediaType: "image/jpeg",
            mediaUri: "media://inbound/feeb451b---b97814f2.jpg",
        },
        { path: SIGNED_URL, name: "feeb451b.jpg" },
    );
    for (const key of ["mediaUrls", "MediaUrls", "mediaUrl", "MediaUrl"]) {
        const value = ctx[key];
        const refs = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
        for (const ref of refs) {
            assert.ok(
                !String(ref).includes("sig=") && !String(ref).includes("bridge-media"),
                `${key} 里出现了签名 URL：${ref}`,
            );
        }
    }
    assert.deepEqual(ctx.mediaUrls, ["media://inbound/feeb451b---b97814f2.jpg"]);
    assert.deepEqual(ctx.MediaUrls, ["media://inbound/feeb451b---b97814f2.jpg"]);
});

test("mediaUri 缺失时，签名 URL 不得回填进 mediaUrls（这才是冲突根源）", () => {
    const ctx = build(
        {
            mediaPath: "/home/rs/.openclaw/workspace/downloads/feeb451b.jpg",
            mediaType: "image/jpeg",
            // mediaUri 故意缺失
        },
        { path: SIGNED_URL, name: "feeb451b.jpg" },
    );
    assert.equal(
        ctx.mediaUrls,
        undefined,
        "没有稳定引用时必须留空，退回签名 URL 会让重放比较必然冲突",
    );
    assert.equal(ctx.MediaUrls, undefined);
});

test("本次轮次仍能拿到已下载的本地文件", () => {
    const ctx = build(
        {
            mediaPath: "/home/rs/.openclaw/workspace/downloads/feeb451b.jpg",
            mediaType: "image/jpeg",
            mediaUri: "media://inbound/feeb451b---b97814f2.jpg",
        },
        { path: SIGNED_URL, name: "feeb451b.jpg" },
    );
    assert.equal(ctx.mediaPath, "/home/rs/.openclaw/workspace/downloads/feeb451b.jpg");
    assert.equal(ctx.mediaType, "image/jpeg");
});

test("纯文本消息不受影响", () => {
    const ctx = build({});
    assert.equal(ctx.mediaUrls, undefined);
    assert.equal(ctx.mediaPath, undefined);
});
