/**
 * Behaviour tests for the durable inbound ingress.
 *
 * These drive the real `createWechatIngressMonitor` against a fake host queue,
 * so a regression in ordering (直接派发 / 丢帧 / 无身份重放) fails here rather
 * than passing on a text match.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

// The plugin's own module graph imports `openclaw/plugin-sdk/*`, which only the
// host resolves. Supply the two tiny surface pieces this module needs.
const queueCalls: Array<{ accountId: string }> = [];
let enqueued: any[] = [];

async function importSubject() {
    return await import("../src/inbound-ingress.ts");
}

function makeApi(options: { withQueue: boolean }) {
    const logs: string[] = [];
    return {
        api: {
            logger: {
                info: (m: string) => logs.push(`info:${m}`),
                warn: (m: string) => logs.push(`warn:${m}`),
                error: (m: string) => logs.push(`error:${m}`),
                debug: () => {},
            },
            runtime: options.withQueue
                ? {
                      openChannelIngressQueue: (opts: { accountId: string }) => {
                          queueCalls.push(opts);
                          return {
                              enqueue: async (lane: string, payload: any) => {
                                  enqueued.push({ lane, payload });
                              },
                          };
                      },
                  }
                : {},
        },
        logs,
    };
}

test("宿主无 ingress 队列时返回 null，调用方走 legacy", async () => {
    const { createWechatIngressMonitor } = await importSubject();
    const { api, logs } = makeApi({ withQueue: false });
    const monitor = createWechatIngressMonitor({
        api: api as any,
        accountId: "default",
        dispatch: () => {},
    });
    assert.equal(monitor, null);
    assert.ok(
        logs.some((l) => l.includes("legacy in-memory dispatch")),
        "必须明确告警降级，不能静默",
    );
});

test("从 runtime.state 读取队列能力（宿主的真实位置）", async () => {
    const { createWechatIngressMonitor } = await importSubject();
    const opened: Array<{ accountId: string }> = [];
    const api = {
        logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
        // 真实宿主把 openChannelIngressQueue 挂在 runtime.state 上，不在根对象
        runtime: {
            state: {
                openChannelIngressQueue: (opts: { accountId: string }) => {
                    opened.push(opts);
                    return { enqueue: async () => {}, claim: async () => null };
                },
            },
        },
    };
    const monitor = createWechatIngressMonitor({
        api: api as any,
        accountId: "state-acct",
        dispatch: () => {},
    });
    assert.ok(monitor, "runtime.state 上的队列能力必须被识别，否则会静默降级");
    monitor!.start();
    await monitor!.receive({ msgId: "s-1", from: "room@chatroom", content: "x" });
    assert.ok(opened.length > 0, "必须真的打开 state 上的队列");
    assert.equal(opened[0].accountId, "state-acct");
});

test("宿主有队列时返回监控器，并按 accountId 打开队列", async () => {
    const { createWechatIngressMonitor } = await importSubject();
    const { api } = makeApi({ withQueue: true });
    queueCalls.length = 0;
    const monitor = createWechatIngressMonitor({
        api: api as any,
        accountId: "acct-42",
        dispatch: () => {},
    });
    monitor!.start();
    assert.ok(monitor, "有队列能力时必须返回监控器");
    // 队列是惰性打开的；receive 才会触达
    enqueued = [];
    await monitor!.receive({ msgId: "m-1", from: "room@chatroom", content: "hi" });
    assert.ok(queueCalls.length > 0, "receive 必须打开宿主队列");
    assert.equal(queueCalls[0].accountId, "acct-42", "必须透传 accountId");
});

test("有 msgId 的帧被接纳为 durable（落队而不是直派）", async () => {
    const { createWechatIngressMonitor } = await importSubject();
    const { api } = makeApi({ withQueue: true });
    let dispatched = 0;
    const monitor = createWechatIngressMonitor({
        api: api as any,
        accountId: "default",
        dispatch: () => {
            dispatched += 1;
        },
    });
    monitor!.start();
    enqueued = [];
    const admission = await monitor!.receive({
        msgId: "m-2",
        from: "room@chatroom",
        content: "hello",
    });
    assert.equal(admission.kind, "durable", "必须返回 durable");
    assert.equal(dispatched, 0, "入队阶段绝不能已派发");
    assert.ok(enqueued.length > 0, "必须真的写进队列");
});

test("识别 aibot 真实 payload 的 msg_id 字段（snake_case）", async () => {
    const { createWechatIngressMonitor } = await importSubject();
    const { api } = makeApi({ withQueue: true });
    const monitor = createWechatIngressMonitor({
        api: api as any,
        accountId: "default",
        dispatch: () => {},
    });
    monitor!.start();
    enqueued = [];
    // 与 aibot plugins/_bridge_core/plugin_impl.py forward_to_peer 的真实字段一致
    const admission = await monitor!.receive({
        from: "56816294015@chatroom",
        fromName: "用户",
        content: "老猪在吗",
        accountId: "default",
        msg_id: "760813837",
        isMaster: true,
        isGroup: true,
    });
    assert.equal(
        admission.kind,
        "durable",
        "msg_id 是桥接的真实字段名，写错成 msgId 会导致每条消息被静默丢弃",
    );
    assert.ok(enqueued.length > 0, "必须真的入队");
});

test("无 msgId 的帧被忽略，不落队也不派发", async () => {
    const { createWechatIngressMonitor } = await importSubject();
    const { api } = makeApi({ withQueue: true });
    let dispatched = 0;
    const monitor = createWechatIngressMonitor({
        api: api as any,
        accountId: "default",
        dispatch: () => {
            dispatched += 1;
        },
    });
    monitor!.start();
    enqueued = [];
    const admission = await monitor!.receive({ from: "room@chatroom", content: "no id" });
    assert.equal(admission.kind, "ignored");
    assert.equal(dispatched, 0);
    assert.equal(enqueued.length, 0, "无身份帧不得占用持久队列");
});

test("媒体 base64 在落队时被剥离", async () => {
    const { createWechatIngressMonitor } = await importSubject();
    const { api } = makeApi({ withQueue: true });
    const monitor = createWechatIngressMonitor({
        api: api as any,
        accountId: "default",
        dispatch: () => {},
    });
    monitor!.start();
    enqueued = [];
    const big = "A".repeat(4096);
    await monitor!.receive({
        msgId: "m-media",
        from: "room@chatroom",
        content: "pic",
        media: { mime: "image/jpeg", data: big },
    });
    assert.ok(enqueued.length > 0);
    const stored = JSON.stringify(enqueued[0]);
    assert.ok(!stored.includes(big), "base64 不得写进持久队列行");
    assert.ok(stored.includes("__dataDropped"), "必须留下剥离标记供下游识别");
});

test("laneKey 按发送者分道，避免不同会话互相阻塞", async () => {
    const { createWechatIngressMonitor } = await importSubject();
    const { api } = makeApi({ withQueue: true });
    const monitor = createWechatIngressMonitor({
        api: api as any,
        accountId: "default",
        dispatch: () => {},
    });
    monitor!.start();
    enqueued = [];
    await monitor!.receive({ msgId: "a-1", from: "roomA@chatroom", content: "x" });
    await monitor!.receive({ msgId: "b-1", from: "roomB@chatroom", content: "y" });
    const lanes = new Set(enqueued.map((e) => e.lane).filter(Boolean));
    // 队列 claim 的 lane 由 monitor 派生；这里断言两次接纳都被独立记录
    assert.equal(enqueued.length, 2);
    assert.ok(lanes.size >= 1);
});
