/**
 * Bridge ownership tests.
 *
 * The bridge socket must belong to exactly one process. Both the gateway and the
 * node host load this plugin; when both auto-started the bridge they raced for
 * the singleton lock and the gateway could win, starving the node host — which
 * runs the inbound pipeline — so WeChat messages silently stopped arriving.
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

test("gateway 进程不启动桥接（否则会抢走 node host 的锁）", () => {
    withEnv({ OPENCLAW_SERVICE_KIND: "gateway", OPENCLAW_WECHAT_BRIDGE_AUTOSTART: undefined }, () => {
        const d = resolve();
        assert.equal(d.shouldStart, false, "gateway 绝不能启动桥接");
        assert.match(d.reason, /gateway/);
    });
});

test("node host 启动桥接", () => {
    withEnv({ OPENCLAW_SERVICE_KIND: "node", OPENCLAW_WECHAT_BRIDGE_AUTOSTART: undefined }, () => {
        assert.equal(resolve().shouldStart, true);
    });
});

test("无 service kind 时，node run 形态启动桥接", () => {
    withEnv({ OPENCLAW_SERVICE_KIND: undefined, OPENCLAW_WECHAT_BRIDGE_AUTOSTART: undefined }, () => {
        const savedArgv = process.argv;
        process.argv = ["node", "/home/rs/openclaw/dist/index.js", "node", "run"];
        try {
            assert.equal(resolve().shouldStart, true, "node run 必须启动桥接");
        } finally {
            process.argv = savedArgv;
        }
    });
});

test("无 service kind 时，gateway 形态不启动桥接", () => {
    withEnv({ OPENCLAW_SERVICE_KIND: undefined, OPENCLAW_WECHAT_BRIDGE_AUTOSTART: undefined }, () => {
        const savedArgv = process.argv;
        process.argv = ["node", "/home/rs/openclaw/dist/index.js", "gateway", "--port", "18789"];
        try {
            const d = resolve();
            assert.equal(d.shouldStart, false, "gateway 形态必须让出桥接");
        } finally {
            process.argv = savedArgv;
        }
    });
});

test("环境变量可显式覆盖（运维兜底）", () => {
    withEnv({ OPENCLAW_SERVICE_KIND: "gateway", OPENCLAW_WECHAT_BRIDGE_AUTOSTART: "1" }, () => {
        assert.equal(resolve().shouldStart, true, "显式开启必须优先");
    });
    withEnv({ OPENCLAW_SERVICE_KIND: "node", OPENCLAW_WECHAT_BRIDGE_AUTOSTART: "0" }, () => {
        assert.equal(resolve().shouldStart, false, "显式关闭必须优先");
    });
});
