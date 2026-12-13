import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { resolveWechatConversationAvatar } from "./avatar-resolver.js";
import { resolveWechatExtensionConfig } from "./config.js";
import { sendWechatToolAuthNotice } from "./dedup.js";
import { buildWechatInboundContext, buildWechatInboundLogLine } from "./inbound-context.js";
import type { WechatIngressLifecycle } from "./inbound-ingress.js";
import { resolveWechatInboundMedia } from "./media.js";
import { dispatchWechatReplyForInbound } from "./reply-delivery.js";
import { consumeWechatInteractiveReply, enqueueWechatInboundToolAuth } from "./runtime.js";

export const WECHAT_EXTENSION_BUILD_MARKER =
    "wechat-runtime-migration-20261013";

/**
 * Resolve the portrait shown for this conversation.
 *
 * A group session must NOT carry the speaking member's picture: every message
 * would repaint the sidebar row with whoever spoke last, so one group looks
 * like several different chats over time. The bridge serves group portraits
 * through the same signed endpoint — the id is `xxx@chatroom` instead of a
 * wxid — so we simply pick which id to ask about.
 */
async function resolveInboundConversationAvatar(params: {
    inbound: { resolvedSenderId: string; from?: string; isGroup?: boolean };
    cfg: Record<string, unknown>;
    logger: OpenClawPluginApi["logger"];
}): Promise<string | undefined> {
    const bridge = resolveWechatExtensionConfig(params.cfg, params.logger);
    const senderId = params.inbound.resolvedSenderId?.trim();
    const conversationId = params.inbound.from?.trim();
    const isGroup = params.inbound.isGroup === true || conversationId?.endsWith("@chatroom") === true;
    // 群聊取群头像（群 ID），私聊取对方头像（发送者 wxid）。
    const wxid = isGroup ? conversationId : senderId;
    if (!wxid) {
        return undefined;
    }
    if (!wxid.startsWith("wxid_") && !wxid.endsWith("@chatroom")) {
        // Raw ids have no portrait endpoint.
        return undefined;
    }
    const baseUrl = bridge.bridgeDownloadBaseUrl
        || (bridge.bridgeDownloadHost ? `http://${bridge.bridgeDownloadHost}:9090` : "");
    if (!baseUrl) {
        return undefined;
    }
    return await resolveWechatConversationAvatar({
        wxid,
        config: {
            bridgeBaseUrl: baseUrl,
            avatarToken: bridge.bridgeMediaToken || "",
            logger: params.logger,
        },
    });
}

export async function handleInboundMessage(
    api: OpenClawPluginApi,
    body: any,
    turnAdoptionLifecycle?: WechatIngressLifecycle,
): Promise<void> {
    const logBody = { ...body };
    if (logBody.media?.data) {
        logBody.media = { ...logBody.media, data: `[base64 data, length: ${logBody.media.data.length}]` };
    }
    // api.logger.debug(`[WeChat] Inbound WS message: ${JSON.stringify(logBody)}`);
    const {
        from,
        content,
        accountId,
        media,
    } = body;

    const runtime = api.runtime;
    const cfg = (typeof runtime?.config?.current === "function" ? runtime.config.current() : (api as any)?.config) || {};

    if (runtime.channel.activity?.record) {
        runtime.channel.activity.record({
            channel: "wechat",
            accountId: accountId || "default",
            direction: "inbound",
        });
    }

    if (!from || (!content && !media)) {
        throw new Error("Missing from or content/media");
    }

    const resolvedMedia = media
        ? await resolveWechatInboundMedia({
            media,
            cfg: cfg as Record<string, unknown>,
            logger: api.logger,
        })
        : {};
    let inbound = buildWechatInboundContext({
        body,
        media: resolvedMedia,
    });
    // Conversation portrait: core only renders a `media://inbound/<id>`
    // reference, so the picture has to be in the core store before the
    // context is finalised. Every failure is silent — an avatar must never
    // cost the user their message, so this resolves to undefined on error.
    const conversationAvatar = await resolveInboundConversationAvatar({
        inbound,
        cfg: cfg as Record<string, unknown>,
        logger: api.logger,
    }).catch(() => undefined);
    const selected = !media && typeof content === "string"
        ? consumeWechatInteractiveReply({
            sessionKey: inbound.sessionKey,
            senderId: inbound.resolvedSenderId,
            content,
        })
        : undefined;
    if (selected) {
        body.content = selected.value;
        inbound = buildWechatInboundContext({
            body,
            media: resolvedMedia,
            conversationAvatar,
        });
        api.logger.info(`[WeChat] Interactive selection received: ${selected.label}`);
    } else if (conversationAvatar) {
        // The first build ran before the portrait resolved; rebuild once with it
        // so the session origin carries the avatar on this very turn.
        inbound = buildWechatInboundContext({
            body,
            media: resolvedMedia,
            conversationAvatar,
        });
    }
    const {
        chatType,
        conversationLabel,
        ctx,
        isMaster,
        messageId,
        resolvedSenderId,
        resolvedSenderName,
        sessionChatKey,
        sessionKey,
    } = inbound;
    api.logger.info(buildWechatInboundLogLine({
        inbound,
        buildMarker: WECHAT_EXTENSION_BUILD_MARKER,
    }));

    enqueueWechatInboundToolAuth({
        sessionKey,
        // 入口的 from 已归一为稳定 peer（私聊 wxid / 群聊 chatroom）；
        // 这里不能再拿 body.from 的桥接别名去写 tool-auth 记录。
        from: sessionChatKey,
        accountId: accountId || "default",
        chatType,
        conversationLabel,
        senderId: resolvedSenderId,
        senderName: resolvedSenderName,
        isMaster,
        content: content || "",
        messageId,
        createdAt: Date.now(),
    });

    const bridgeConfig = resolveWechatExtensionConfig(cfg, api.logger);

    // 技能级权限**不在这里**做。
    //
    // 这里曾经有一段「按消息文本猜用户想调哪个技能」的判断，把 skill 名拆成
    // 词元（hengli / qunfang / api）后对正文做子串匹配 —— 结果用户消息里的
    // 密码 `Bajie@2026a2api` 含有 "api"，一条「帮我注册账号」被整条拦下。
    // 猜文本既会误伤（夹在别的词里也算），也会漏拦（不提名字就绕过）。
    //
    // 真正的技能级权限在 tool-auth-before-hook.ts:439：
    //   模型实际执行 `python3 ~/.openclaw/skills/<skill>/scripts/xxx.py` 时，
    //   按命令里的技能路径解析出 skillId，命中 toolAuthBlockedSkills 就拒绝。
    //   判定对象是「真的调了什么」，不猜。
    //
    // 所以消息一律放行到模型；模型若试图调用被禁技能，工具层会拦并
    // 注入权限说明（tool-auth-before-hook.ts:155 的 permission context）。

    await dispatchWechatReplyForInbound({
        api,
        runtime,
        cfg,
        inbound,
        sendWechatToolAuthNotice,
        turnAdoptionLifecycle,
    });
}
