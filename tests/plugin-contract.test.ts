/**
 * Contract tests for the official channel-plugin manifest and entry shape.
 *
 * These assert the three things the audit found broken:
 *   1. teardown goes through the official lifecycle hooks (the core never
 *      calls a plugin-level `unregister`);
 *   2. the manifest carries the keys every bundled channel declares;
 *   3. the entry-level configSchema mirrors the manifest instead of an empty
 *      schema that rejects all config.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

function read(rel: string): string {
    return readFileSync(join(root, rel), "utf8");
}

function manifest(): Record<string, any> {
    return JSON.parse(read("openclaw.plugin.json"));
}

test("manifest 具备官方渠道全部必填键", () => {
    const m = manifest();
    // 28/28 bundled channels declare every one of these.
    for (const key of ["id", "categories", "name", "description", "activation", "channels", "configSchema"]) {
        assert.ok(key in m, `manifest 缺少官方必填键: ${key}`);
    }
    assert.deepEqual(m.categories, ["channels"], "categories 必须是 channels");
    assert.equal(typeof m.name, "string");
    assert.ok(m.name.trim().length > 0);
});

test("manifest 声明 onStartup=true（微信必须开机连桥接）", () => {
    const m = manifest();
    // Bundled channels mostly use false because they activate on demand; WeChat
    // owns the bridge socket and must load at process start.
    assert.equal(m.activation?.onStartup, true);
});

test("manifest 不再写 version（避免与 package.json 漂移）", () => {
    assert.ok(!("version" in manifest()), "版本号只应存在于 package.json");
    const pkg = JSON.parse(read("package.json"));
    assert.ok(typeof pkg.version === "string" && pkg.version.length > 0);
});

test("入口用官方生命周期钩子做清理，而不是 plugin.unregister", () => {
    const src = read("index.ts");
    assert.match(
        src,
        /registerRuntimeLifecycle/,
        "必须注册 registerRuntimeLifecycle，否则 reload 时桥接 socket 泄漏",
    );
    assert.match(src, /registerService/, "必须注册 service 以覆盖 stop() 路径");
    // 只允许出现在注释里（说明为什么不能用），不能是真实的键
    const codeOnly = src
        .split("\n")
        .filter((line) => !line.trim().startsWith("//"))
        .join("\n");
    assert.doesNotMatch(
        codeOnly,
        /^\s*unregister\s*\(/m,
        "核心从不调用插件级 unregister，它是死代码",
    );
});

test("清理钩子确实调用 closeWechatBridgeResources", () => {
    const src = read("index.ts");
    const lifecycleBlock = src.slice(src.indexOf("registerRuntimeLifecycle"));
    const closeAt = lifecycleBlock.indexOf("closeWechatBridgeResources");
    assert.ok(closeAt > -1, "runtime lifecycle 清理必须关闭桥接资源");
    // 也要在 service.stop 里兜底
    const serviceBlock = src.slice(src.indexOf("registerService"));
    assert.ok(
        serviceBlock.indexOf("closeWechatBridgeResources") > -1,
        "service.stop 必须兜底关闭桥接",
    );
});

test("入口 configSchema 与 manifest 一致，不是空 schema", () => {
    const src = read("index.ts");
    assert.doesNotMatch(src, /emptyPluginConfigSchema/, "空 schema 会让 CLI 校验直接拒绝任何配置");
    assert.match(src, /wechatChannelConfigSchema\.schema/, "必须复用真实 schema");
});

test("入口文件能被真实加载（拦 undefined 引用）", async () => {
    // 文本断言抓不到 "X is not defined"。真的 import 一次，让运行时自己说话。
    const mod = await import("../index.ts");
    const plugin = mod.default as any;
    assert.equal(plugin.id, "wechat");
    assert.ok(plugin.configSchema, "plugin.configSchema 必须存在");
    assert.ok(
        plugin.configSchema.jsonSchema,
        "configSchema.jsonSchema 必须存在（否则 CLI 校验会拒绝全部配置）",
    );
    assert.equal(plugin.configSchema.jsonSchema.type, "object");
    const props = Object.keys(plugin.configSchema.jsonSchema.properties ?? {});
    assert.ok(props.includes("wsPort"), "入口 schema 必须声明 wsPort，与实际配置对齐");
    assert.equal(typeof plugin.register, "function");
});

test("入口 configSchema 覆盖 manifest 声明的配置键", () => {
    const m = manifest();
    const manifestProps = Object.keys(m.configSchema?.properties ?? {});
    assert.ok(manifestProps.length > 0, "manifest configSchema 应声明配置键");
    // 入口 schema 指向同一份 wechatChannelConfigSchema，抽查几个关键键
    const channelSchemaSrc = read("src/channel-config-schema.ts");
    for (const key of ["wsHost", "wsPort", "wsPath"]) {
        assert.ok(manifestProps.includes(key), `manifest 应声明 ${key}`);
        assert.ok(channelSchemaSrc.includes(key), `channel schema 应声明 ${key}`);
    }
});
