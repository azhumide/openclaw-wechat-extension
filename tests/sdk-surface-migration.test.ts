// T15：SDK 面迁移（弃用面零引用 + 官方替代落位）。
//
// 背景（2026-10-13 契约审计）：openclaw beta（2026.10.5-beta.2）的
// `plugin-runtime-api-compat-aliases` 弃用记录列出多个 runtime 面：
//   - PluginRuntime.channel.reply.createReplyDispatcherWithTyping
//   - PluginRuntime.channel.reply.finalizeInboundContext
//   - PluginRuntime.channel.media.fetchRemoteMedia
//   - ...
// 官方渠道（mattermost/slack/discord/signal）已全部迁移到：
//   - `openclaw/plugin-sdk/reply-runtime` 直连（finalizeInboundContext 等）
//   - `createChannelMessageReplyPipeline`（若需要 replyPipeline）
// 本插件同样完成了迁移；并且弃用的 `interactiveReplyToPresentation` 别名
// （message-presentation-legacy-bridges）换成官方实现名
// `legacyInteractiveReplyToPresentation`。
//
// 本测试把这些迁移固定成结构不变量：谁再把弃用面引回来，这里立刻变红。
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..", "src");

const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

/**
 * 去掉 // 行注释与块注释（保留字符串内的 // ，如 URL）。
 * 结构断言必须对「代码」而不是「注释」生效：注释里提及被禁模式是允许的
 * （本仓库习惯在注释记录迁移背景），代码里出现才是违规。
 */
function stripComments(src: string): string {
    let out = "";
    let i = 0;
    const n = src.length;
    let inString: string | null = null;
    let inLine = false;
    let inBlock = false;
    while (i < n) {
        const c = src[i];
        const c2 = src[i + 1];
        if (inLine) {
            if (c === "\n") {
                inLine = false;
                out += c;
            }
            i += 1;
            continue;
        }
        if (inBlock) {
            if (c === "*" && c2 === "/") {
                inBlock = false;
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if (inString) {
            out += c;
            if (c === "\\") {
                out += c2 ?? "";
                i += 2;
                continue;
            }
            if (c === inString) inString = null;
            i += 1;
            continue;
        }
        if (c === "/" && c2 === "/") {
            inLine = true;
            i += 2;
            continue;
        }
        if (c === "/" && c2 === "*") {
            inBlock = true;
            i += 2;
            continue;
        }
        if (c === '"' || c === "'" || c === "`") {
            inString = c;
            out += c;
            i += 1;
            continue;
        }
        out += c;
        i += 1;
    }
    return out;
}

const readCode = (rel: string) => stripComments(read(rel));

describe("T15 SDK 面迁移：弃用面零引用", () => {
    test("reply-delivery.ts 不再触碰 runtime.channel.reply.*（弃用面）", () => {
        assert.doesNotMatch(
            readCode("reply-delivery.ts"),
            /runtime\.channel\.reply\./,
            "runtime.channel.reply.* 已进官方弃用名单（plugin-runtime-api-compat-aliases）；" +
                "应改为从 openclaw/plugin-sdk/reply-runtime 直连导入",
        );
    });

    test("reply-delivery.ts 从 reply-runtime 直连导入 finalizeInboundContext", () => {
        assert.match(
            readCode("reply-delivery.ts"),
            /import\s*\{[^}]*finalizeInboundContext[^}]*\}\s*from\s*"openclaw\/plugin-sdk\/reply-runtime"/,
            "finalizeInboundContext 应从官方 reply-runtime 子路径导入（官方渠道同款）",
        );
    });

    test("不再自行构造 dispatcher（baseDispatcher/dispatcherOptions 已移除）", () => {
        assert.doesNotMatch(
            readCode("reply-delivery.ts"),
            /createReplyDispatcherWithTyping/,
            "不应再自行构造 dispatcher；不传 dispatcherOptions 时核心按默认派发管线执行",
        );
        assert.doesNotMatch(
            readCode("reply-delivery.ts"),
            /dispatcherOptions:\s*\{/,
            "dispatcherOptions 块（原先摊平的是四个非法键）应已删除",
        );
    });

    test("interactive-fallback.ts 使用官方实现名而非弃用别名", () => {
        const src = readCode("interactive-fallback.ts");
        assert.match(
            src,
            /legacyInteractiveReplyToPresentation/,
            "应使用官方的 legacyInteractiveReplyToPresentation（@deprecated 别名 interactiveReplyToPresentation 在其移除观察名单）",
        );
        assert.doesNotMatch(
            src,
            /[^y]interactiveReplyToPresentation\s*\(/,
            "不应再调用旧别名 interactiveReplyToPresentation（官方按零读者条件拆除该桥）",
        );
    });

    test("sessionInitRetry 退避重试已声明（慢启动期间的消息不被吞掉）", () => {
        assert.match(
            readCode("reply-delivery.ts"),
            /sessionInitRetry:\s*\{[\s\S]{0,120}?delaysMs:\s*\[[^\]]+\]/,
            "应声明 sessionInitRetry.delaysMs —— 官方渠道（discord/signal）同款用法；" +
                "DB 启动检查期记录拒绝时由核心退避重试，避免丢消息",
        );
    });
});

describe("T15 P3：出站失败语义（proven no-dispatch 标记）", () => {
    test("outbound-send.ts 的发送前失败出口标记 PlatformMessageNotDispatchedError", () => {
        const src = readCode("outbound-send.ts");
        assert.match(
            src,
            /import\s*\{[^}]*PlatformMessageNotDispatchedError[^}]*\}\s*from\s*"openclaw\/plugin-sdk\/error-runtime"/,
            "应从 error-runtime 导入官方错误类",
        );
        const hits = src.match(/new PlatformMessageNotDispatchedError\(/g) ?? [];
        assert.ok(
            hits.length >= 4,
            `四个发送前失败出口（sendText/sendMedia/文本回退/本地文件缺失）都应带标记，实际 ${hits.length}`,
        );
        // retryable:false 只允许出现在「确定性本地拒绝」（文件缺失）——
        // 桥接断连是瞬态失败，必须保持可重试（default retryable）。
        const permanent = src.match(/retryable:\s*false/g) ?? [];
        assert.equal(
            permanent.length,
            1,
            "retryable:false 应仅用于本地文件缺失这一确定性拒绝（官方语义：permanent local preflight rejection）",
        );
    });

    test("桥接断连保持可重试（不得标成永久拒绝）", () => {
        const src = readCode("outbound-send.ts");
        // sendText/sendMedia 两处 bridge 失败必须 retryable:true。
        const retryableTrue = src.match(/retryable:\s*true/g) ?? [];
        assert.ok(
            retryableTrue.length >= 3,
            `bridge 断连类失败（sendText/sendMedia/文本回退）应显式 retryable:true，实际 ${retryableTrue.length}`,
        );
    });
});
