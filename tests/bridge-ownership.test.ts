/**
 * Bridge ownership tests.
 *
 * The bridge socket must belong to exactly one process. Both the gateway and the
 * node host load this plugin; when both auto-start the bridge they race for the
 * singleton lock, and whichever wins keeps the socket and starves the other.
 *
 * CURRENT OWNERSHIP: the gateway (2026-10-27 migration experiment). The node
 * host's memory-core instance kept dying — PluginInstanceUnavailableError on
 * every session update — so WeChat memory writes silently stopped there, while
 * the gateway's instance stayed healthy.
 *
 * Ownership must stay a deliberate decision. Flipping it back means flipping
 * every expectation below, which is exactly why they are spelled out.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveWechatBridgeAutostartDecision as resolve } from "../src/bridge-autostart.ts";

function withEnv(env: Record<string, string | undefined>, fn: () => void) {
    const saved: Record<string, string | undefined> = {};
    for (const key of Object.keys(env)) {
        saved[key] = process.env[key];
        if (env[key] === undefined) delete process.env[key];
        else process.env[key] = env[key]!;
    }
    const savedArgv = process.argv;
    try {
        fn();
    } finally {
        for (const key of Object.keys(saved)) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
        process.argv = savedArgv;
    }
}

test("gateway 进程持有桥接", () => {
    withEnv({ OPENCLAW_SERVICE_KIND: "gateway", OPENCLAW_WECHAT_BRIDGE_AUTOSTART: undefined }, () => {
        const d = resolve();
        assert.equal(d.shouldStart, true, "gateway 必须持有桥接");
        assert.match(d.reason, /gateway/);
    });
});

test("node host 让出桥接（否则两个进程抢锁）", () => {
    withEnv({ OPENCLAW_SERVICE_KIND: "node", OPENCLAW_WECHAT_BRIDGE_AUTOSTART: undefined }, () => {
        const d = resolve();
        assert.equal(d.shouldStart, false, "node host 绝不能同时连桥接");
        assert.match(d.reason, /node/);
    });
});

test("无 service kind 时，gateway argv 持有桥接", () => {
    withEnv({ OPENCLAW_SERVICE_KIND: undefined, OPENCLAW_WECHAT_BRIDGE_AUTOSTART: undefined }, () => {
        const savedArgv = process.argv;
        process.argv = ["node", "/home/rs/openclaw/dist/index.js", "gateway", "--port", "18789"];
        try {
            assert.equal(resolve().shouldStart, true, "gateway argv 必须持有桥接");
        } finally {
            process.argv = savedArgv;
        }
    });
});

test("无 service kind 时，node run argv 让出桥接", () => {
    withEnv({ OPENCLAW_SERVICE_KIND: undefined, OPENCLAW_WECHAT_BRIDGE_AUTOSTART: undefined }, () => {
        const savedArgv = process.argv;
        process.argv = ["node", "/home/rs/openclaw/dist/index.js", "node", "run"];
        try {
            assert.equal(resolve().shouldStart, false, "node run 必须让出桥接");
        } finally {
            process.argv = savedArgv;
        }
    });
});

test("环境变量可显式覆盖（运维兜底）", () => {
    withEnv({ OPENCLAW_SERVICE_KIND: "node", OPENCLAW_WECHAT_BRIDGE_AUTOSTART: "1" }, () => {
        assert.equal(resolve().shouldStart, true, "显式开启必须优先");
    });
    withEnv({ OPENCLAW_SERVICE_KIND: "gateway", OPENCLAW_WECHAT_BRIDGE_AUTOSTART: "0" }, () => {
        assert.equal(resolve().shouldStart, false, "显式关闭必须优先");
    });
});

test("两个角色的持有判定互斥（不变量）", () => {
    let gatewayOwns = false;
    let nodeOwns = false;
    withEnv({ OPENCLAW_SERVICE_KIND: "gateway", OPENCLAW_WECHAT_BRIDGE_AUTOSTART: undefined }, () => {
        gatewayOwns = resolve().shouldStart;
    });
    withEnv({ OPENCLAW_SERVICE_KIND: "node", OPENCLAW_WECHAT_BRIDGE_AUTOSTART: undefined }, () => {
        nodeOwns = resolve().shouldStart;
    });
    assert.notEqual(gatewayOwns, nodeOwns, "两个角色必须恰好一个持有桥接");
});
