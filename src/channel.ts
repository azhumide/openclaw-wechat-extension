import type { ChannelPlugin } from "openclaw/plugin-sdk";
import {
    buildChannelOutboundSessionRoute,
    type ChannelOutboundSessionRouteParams,
} from "openclaw/plugin-sdk/channel-core";
import {
    createMessageReceiptFromOutboundResults,
    defineChannelMessageAdapter,
    type ChannelMessageSendResult,
    type MessageReceiptPartKind,
} from "openclaw/plugin-sdk/channel-outbound";
import {
    getWechatRuntime,
    resolveWechatRecentDirectChatKeyForSender,
} from "./runtime.js";
import { hasLiveWechatBridgeClient, ensureWechatBridgeStartedForChannelStart } from "./bridge-runtime.js";
import { resolveWechatExtensionConfig } from "./config.js";
import {
    inferWechatRouteTargetChatType,
    looksLikeWechatTargetId,
    normalizeWechatMessagingTarget,
    parseWechatExplicitTarget,
    stripWechatRouteTargetPrefixes,
    WECHAT_MESSAGING_TARGET_PREFIXES,
} from "./channel-targets.js";
import {
    sendWechatOutboundMedia,
    sendWechatOutboundText,
    summarizeWechatOutboundTextForLog,
} from "./outbound-send.js";
import { wechatChannelConfigSchema } from "./channel-config-schema.js";
import { handleWechatReactionAction } from "./channel-reactions.js";

const WECHAT_CHANNEL_MODE = "bridge-ws";

function createWechatSendReceipt(params: {
    messageId?: string;
    target: string;
    kind: MessageReceiptPartKind;
    replyToId?: string | null;
}) {
    const messageId = params.messageId?.trim();
    return createMessageReceiptFromOutboundResults({
        results: messageId
            ? [
                {
                    channel: "wechat",
                    messageId,
                    conversationId: params.target,
                },
            ]
            : [],
        threadId: params.target,
        replyToId: params.replyToId ?? undefined,
        kind: params.kind,
    });
}

function assertWechatOutboundSent(
    result: Awaited<ReturnType<typeof sendWechatOutboundText | typeof sendWechatOutboundMedia>>,
    action: "text" | "media",
) {
    if (result?.ok !== false) {
        return;
    }
    const error = result.error;
    if (error instanceof Error) {
        throw error;
    }
    throw new Error(`WeChat ${action} send failed`);
}

function toWechatMessageSendResult(params: {
    result: Awaited<ReturnType<typeof sendWechatOutboundText | typeof sendWechatOutboundMedia>>;
    target: string;
    kind: MessageReceiptPartKind;
    replyToId?: string | null;
}): ChannelMessageSendResult {
    const messageId =
        typeof params.result?.messageId === "string" ? params.result.messageId.trim() : "";
    return {
        ...(messageId ? { messageId } : {}),
        receipt: createWechatSendReceipt({
            messageId,
            target: params.target,
            kind: params.kind,
            replyToId: params.replyToId,
        }),
    };
}

const wechatMessageAdapter = defineChannelMessageAdapter({
    id: "wechat",
    durableFinal: {
        capabilities: {
            text: true,
            media: true,
            replyTo: true,
            // 核心 durable 分支的默认必需位（capabilities.ts:
            // `params.messageSendingHooks !== false`）。缺失会导致核心
            // 静默回退 legacy 直发，不报错、不打日志。
            // 注意：入站回复走标准 direct 分支（路径 ②）时不校验此位；
            // 它影响的是出站（message 工具 / queuePolicy 路径）的 durable 分支。
            messageSendingHooks: true,
        },
    },
    send: {
        text: async (ctx) => {
            const result = await sendWechatOutboundText({
                to: ctx.to,
                text: ctx.text,
                accountId: ctx.accountId,
                replyToId: ctx.replyToId,
            });
            assertWechatOutboundSent(result, "text");
            return toWechatMessageSendResult({
                result,
                target: ctx.to,
                kind: "text",
                replyToId: ctx.replyToId,
            });
        },
        media: async (ctx) => {
            const result = await sendWechatOutboundMedia({
                to: ctx.to,
                text: ctx.text,
                mediaUrl: ctx.mediaUrl,
                accountId: ctx.accountId,
                replyToId: ctx.replyToId,
                audioAsVoice: ctx.audioAsVoice,
            });
            assertWechatOutboundSent(result, "media");
            return toWechatMessageSendResult({
                result,
                target: ctx.to,
                kind: ctx.audioAsVoice ? "voice" : "media",
                replyToId: ctx.replyToId,
            });
        },
    },
});

function resolveWechatOutboundDirectSessionPeerId(targetIdRaw: string): {
    peerId: string;
    canonicalized: boolean;
    canonicalSource?: "recent-sender";
} {
    const targetId = targetIdRaw.trim().toLowerCase();
    if (!targetId.startsWith("wxid_")) {
        return {
            peerId: targetId,
            canonicalized: false,
        };
    }

    const recentChatKey = resolveWechatRecentDirectChatKeyForSender(targetId);
    if (recentChatKey && !recentChatKey.startsWith("wxid_")) {
        return {
            peerId: recentChatKey,
            canonicalized: recentChatKey !== targetId,
            canonicalSource: "recent-sender",
        };
    }

    return {
        peerId: targetId,
        canonicalized: false,
    };
}

function resolveWechatOutboundSessionRoute(params: ChannelOutboundSessionRouteParams) {
    const targetId = stripWechatRouteTargetPrefixes(params.resolvedTarget?.to || params.target);
    if (!targetId) {
        return null;
    }

    const resolvedKind = params.resolvedTarget?.kind;
    const isGroup =
        resolvedKind === "group" ||
        resolvedKind === "channel" ||
        targetId.toLowerCase().endsWith("@chatroom");
    const directPeer = isGroup
        ? undefined
        : resolveWechatOutboundDirectSessionPeerId(targetId);
    const peerId = isGroup ? targetId.trim().toLowerCase() : directPeer!.peerId;
    if (!peerId) {
        return null;
    }

    if (directPeer?.canonicalized) {
        const runtime = getWechatRuntime();
        const bridgeConfig = resolveWechatExtensionConfig(params.cfg, (runtime as any)?.logger ?? console);
        runtime?.logger?.info?.(
            `[WeChat] Canonicalized outbound direct session target=${summarizeWechatOutboundTextForLog(targetId, bridgeConfig)}` +
            ` peer=${peerId} source=${directPeer.canonicalSource || "unknown"}` +
            ` currentSession=${summarizeWechatOutboundTextForLog(params.currentSessionKey, bridgeConfig)}`,
        );
    }

    return buildChannelOutboundSessionRoute({
        cfg: params.cfg,
        agentId: params.agentId,
        channel: "wechat",
        accountId: params.accountId,
        peer: {
            kind: isGroup ? "group" : "direct",
            id: peerId,
        },
        chatType: isGroup ? "group" : "direct",
        from: isGroup ? `wechat:group:${peerId}` : `wechat:${peerId}`,
        to: isGroup ? `channel:${peerId}` : `user:${peerId}`,
    });
}

const WECHAT_MESSAGE_TOOL_SCHEMA = {
    properties: {
        filePath: {
            type: "string",
            description: "Absolute path to a local media file to send (plugin-owned alias).",
        },
        mediaUrl: {
            type: "string",
            description: "Media URL or path to send (plugin-owned alias).",
        },
        mediaUrls: {
            type: "array",
            description: "Multiple media URLs or paths to send.",
            items: { type: "string" },
        },
        path: {
            type: "string",
            description: "Alias for a local media path.",
        },
        fileUrl: {
            type: "string",
            description: "Alias for a media URL/path.",
        },
    },
    actions: ["send"],
    visibility: "current-channel",
} as const;

const WECHAT_MEDIA_SOURCE_PARAMS = {
    send: ["media", "filePath", "mediaUrl", "mediaUrls", "path", "fileUrl", "attachments"],
} as const;

export const wechatPlugin: ChannelPlugin<any> = {
    id: "wechat",
    meta: {
        id: "wechat",
        label: "WeChat",
        aliases: ["openclaw-weixin", "weixin"],
        selectionLabel: "WeChat (Bridge WS)",
        docsPath: "/docs/channels/wechat",
        blurb: "Connect to WeChat via Python Bridge over WebSocket",
        showConfigured: true,
    },
    capabilities: {
        chatTypes: ["direct", "group"],
        media: true,
        reactions: true,
    },
    config: {
        listAccountIds: (cfg) => {
            const accounts = cfg.channels?.wechat?.accounts;
            return accounts ? Object.keys(accounts) : ["default"];
        },
        resolveAccount: (cfg, accountId) => {
            const acc = cfg.channels?.wechat?.accounts?.[accountId || "default"] || {};
            return {
                accountId: accountId || "default",
                name: acc.name || "WeChat",
                enabled: acc.enabled !== false,
                config: acc,
            };
        },
        isConfigured: () => true,
    },
    configSchema: wechatChannelConfigSchema,
    gateway: {
        startAccount: async (ctx) => {
            try {
                await ensureWechatBridgeStartedForChannelStart();
            } catch (err: any) {
                ctx.log?.warn?.(`WeChat channel ${ctx.accountId} bridge start failed: ${err?.message || err}`);
            }
            if (hasLiveWechatBridgeClient()) {
                ctx.log?.info(`WeChat channel ${ctx.accountId} 已启动，桥接已连接。`);
            } else {
                ctx.log?.info(`WeChat channel ${ctx.accountId} 已启动，等待桥接连接。`);
            }
            while (!ctx.abortSignal.aborted) {
                await new Promise((r) => setTimeout(r, 1000));
            }
            return { ok: true };
        },
    },
    status: {
        buildChannelSummary: ({ snapshot }) => {
            return {
                configured: snapshot.configured ?? true,
                running: snapshot.running ?? true,
                connected: hasLiveWechatBridgeClient(),
                mode: snapshot.mode ?? WECHAT_CHANNEL_MODE,
                lastStartAt: snapshot.lastStartAt ?? null,
                lastStopAt: snapshot.lastStopAt ?? null,
                lastInboundAt: snapshot.lastInboundAt ?? null,
                lastOutboundAt: snapshot.lastOutboundAt ?? null,
                lastProbeAt: snapshot.lastProbeAt ?? null,
                lastError: snapshot.lastError ?? null,
                probe: snapshot.probe ?? null,
            };
        },
        buildAccountSnapshot: ({ account, runtime }) => {
            return {
                ...runtime,
                accountId: account.accountId,
                name: account.name,
                enabled: account.enabled,
                configured: true,
                running: true,
                connected: hasLiveWechatBridgeClient(),
                mode: WECHAT_CHANNEL_MODE,
            };
        },
    },
    messaging: {
        targetPrefixes: WECHAT_MESSAGING_TARGET_PREFIXES,
        normalizeTarget: normalizeWechatMessagingTarget,
        parseExplicitTarget: ({ raw }) => parseWechatExplicitTarget(raw),
        inferTargetChatType: ({ to }) => parseWechatExplicitTarget(to)?.chatType,
        resolveOutboundSessionRoute: resolveWechatOutboundSessionRoute,
        targetResolver: {
            hint: "可使用 wxid_xxx、xxx@chatroom，或直接输入群名/备注",
            looksLikeId: looksLikeWechatTargetId,
            resolveTarget: async ({ input, normalized }) => {
                const id = stripWechatRouteTargetPrefixes(normalized || input);
                const explicitChatType = inferWechatRouteTargetChatType(input);
                const isGroup = explicitChatType === "group" || id.endsWith("@chatroom");
                return {
                    to: id,
                    kind: isGroup ? "group" : "user",
                };
            },
        },
    },
    message: wechatMessageAdapter,
    agentPrompt: {
        messageToolHints: () => [
            "- WeChat send accepts generated media via `media`, `filePath`, or `attachments:[{filePath:\"/absolute/path\"}]`; prefer those fields over plain `MEDIA:` text.",
            "- In message-tool-only turns, do not finish with a `MEDIA:`/`FILE:` marker. Call `message(action=\"send\", message=\"...\", filePath=\"...\")`, then end with only `NO_REPLY`.",
            "- Prefer channel id `wechat` for explicit WeChat sends; legacy `openclaw-weixin` and `weixin` are aliases only.",
        ],
    },
    actions: {
        describeMessageTool: () => ({
            actions: ["send", "react"],
            capabilities: [],
            // 12.6 moved channel-specific send params out of the core schema.
            // These are the aliases our message-tool handler reads; without
            // this contribution the model is told to use `filePath` but the
            // tool schema never exposes it.
            schema: WECHAT_MESSAGE_TOOL_SCHEMA as any,
            mediaSourceParams: WECHAT_MEDIA_SOURCE_PARAMS as any,
        }),
        supportsAction: ({ action }) => action === "react",
        handleAction: handleWechatReactionAction,
    },
    outbound: {
        deliveryMode: "direct",
        extractMarkdownImages: true,
        sendText: sendWechatOutboundText,
        sendMedia: sendWechatOutboundMedia,
    },
};
