import * as path from "node:path";
import type { WechatInboundMediaResolution } from "./media.js";
import { summarizeWechatTextForLog } from "./text.js";

export type WechatInboundContext = {
    from: string;
    fromName?: string;
    content: string;
    accountId: string;
    media?: any;
    groupName?: string;
    senderId?: string;
    senderName?: string;
    /**
     * 微信原生昵称（微信名）。`senderName` 是“群昵称优先”的显示名；群成员设了群昵称时
     * 两者不同，模型需要同时看到才能识别「同一个人有两个名字」。缺省时回落为 senderName。
     */
    senderNickname?: string;
    isGroup: boolean;
    chatType: "group" | "direct";
    isMaster: boolean;
    messageId: string;
    upstreamMessageTraceId?: string;
    resolvedSenderId: string;
    resolvedSenderName: string;
    /** 原生昵称（未设群昵称时与 resolvedSenderName 相同）。 */
    resolvedSenderNickname: string;
    conversationLabel: string;
    sessionChatKey: string;
    sessionKey: string;
    ctx: any;
};

export function buildWechatInboundContext(params: {
    body: any;
    media: WechatInboundMediaResolution;
    /**
     * Core-store reference for the peer's portrait (`media://inbound/<id>`).
     * Core stores it as the session origin avatar and the Control UI renders it.
     * Absent means "no portrait known", which is a normal state, not an error.
     */
    conversationAvatar?: string;
}): WechatInboundContext {
    const {
        from,
        fromName,
        content,
        accountId,
        media,
        groupName,
        senderId,
        senderName,
        senderNickname,
        isGroup: isGroupPayload,
        isMaster: isMasterPayload,
    } = params.body;

    const isGroup = (() => {
        if (from.endsWith("@chatroom")) return true;
        if (from.startsWith("wxid_")) return false;
        if (typeof isGroupPayload === "boolean") return isGroupPayload;
        return false;
    })();

    const chatType = isGroup ? "group" : "direct";
    const isMaster = isMasterPayload === true;
    const messageId = params.body?.messageId ? String(params.body.messageId) : `msg-${Date.now()}`;
    const upstreamMessageTraceId = [
        params.body?.original_msg_id,
        params.body?.msg_id,
        params.body?.originalMsgId,
        params.body?.msgId,
    ]
        .map((value) => value == null ? "" : String(value).trim())
        .find(Boolean);
    const resolvedSenderId = senderId || from;
    const resolvedSenderName = senderName || fromName || "User";
    // The bridge's `from` is a delivery alias for direct chats (for example
    // `azhumideo`), while `senderId` is the stable wxid. Core persists the
    // message-tool origin from `from`; leaving the alias there made the first
    // outbound message tool call create a second session window keyed by the
    // alias. Use the stable id as the direct-chat peer/origin while keeping the
    // human-readable label below.
    const deliveryPeerId = isGroup ? from : resolvedSenderId;

    // 群昵称和微信原生昵称分开保存：显示优先群昵称，模型同时拿到原生昵称才能对齐身份。
    // 桥接没给 senderNickname（老版本桥接）或没设群昵称时，两者一致。
    const resolvedSenderNickname = senderNickname || resolvedSenderName;
    const conversationLabel = isGroup ? (groupName || fromName || from) : resolvedSenderName;
    // Direct bridge callbacks may use a delivery alias in `from`; senderId is
    // the stable WeChat identity. Keep `from` for delivery, not session state.
    const sessionChatKey = (isGroup ? from : resolvedSenderId).trim().toLowerCase();
    const sessionKey = `agent:main:wechat:${chatType}:${sessionChatKey}`;
    const mediaPath = params.media.mediaPath;
    const mediaType = params.media.mediaType;
    // Durable media reference for message facts: prefer the core-store URI
    // (`media://inbound/<id>`, persisted by resolveWechatInboundMedia). It never
    // expires, survives transcript redaction, and is served by the gateway's
    // authenticated media route. The bridge URL is signed and short-lived, so it
    // only remains as a fallback when no store copy was persisted.
    const mediaUri = params.media.mediaUri;
    const bridgeMediaUrl =
        media && typeof media.path === "string" && media.path.startsWith("http")
            ? media.path
            : undefined;
    // Only the core-store URI may reach the transcript.
    //
    // The bridge URL is signed (`?expires=…&sig=…`) and the transcript writer
    // redacts secret-shaped query values before persisting. That produced two
    // byte shapes for the same message — `sig=<hex>` on the candidate and
    // `sig=***` on the stored copy — so the idempotency comparator
    // (messagesMatchForIdempotentReplay, a strict deep-equal) declared a
    // conflict and dropped every WeChat attachment. `mediaPath` still carries
    // the downloaded file for the current turn; only the durable reference
    // belongs in transcript facts.
    const durableMediaUrl = mediaUri;
    if (!mediaUri && bridgeMediaUrl) {
        // Degraded path: keep the turn working, but say so loudly — this is the
        // shape that re-introduces the idempotency conflict on replay.
        params.logger?.warn?.(
            `[WeChat] no core-store copy for inbound media; transcript will carry a signed bridge URL (replay may conflict)`,
        );
    }
    const commandText = content || "";
    const isTextSlashCommand = commandText.trimStart().startsWith("/");
    const commandAuthorized = isTextSlashCommand && isMaster;

    const peer = {
        id: sessionChatKey,
        kind: isGroup ? ("group" as const) : ("dm" as const),
    };

    const ctx: any = {
        channel: "wechat",
        accountId: accountId || "default",
        source: `wechat:${sessionChatKey}`,
        OriginatingChannel: "wechat",
        OriginatingTo: deliveryPeerId,
        Provider: "wechat",
        Surface: "wechat",
        peer,
        author: {
            id: `wechat:${resolvedSenderId}`,
            name: resolvedSenderName,
            isBot: false,
            isMaster,
        },
        conversationLabel,
        ConversationLabel: conversationLabel,
        // 核心 message tool 的隐式目标解析优先看这组 current* 字段；
        // 私聊必须给 wxid，不能让别名从会话展示名/来源字段漏进来。
        currentChannelProvider: "wechat",
        currentChannelId: deliveryPeerId,
        currentMessagingTarget: deliveryPeerId,
        currentChatType: chatType,
        groupSubject: isGroup ? (groupName || fromName || from) : undefined,
        GroupSubject: isGroup ? (groupName || fromName || from) : undefined,
        senderName: resolvedSenderName,
        SenderName: resolvedSenderName,
        senderNickname: resolvedSenderNickname,
        SenderNickname: resolvedSenderNickname,
        // 原生昵称走 SenderUsername：核心的 senderIdentity 会把 name + username 一起交给模型
        // （src/auto-reply/reply/inbound-meta.ts），这样模型能同时看到「群昵称」和「微信名」，
        // 知道是同一个人。只在两者不同（即确实设了群昵称）时才写，避免冗余。
        // 权限侧零风险：本机 tools.toolsBySender 未配置，且 ownerAllowFrom 走 channel:id 优先匹配。
        senderUsername: resolvedSenderNickname !== resolvedSenderName ? resolvedSenderNickname : undefined,
        SenderUsername: resolvedSenderNickname !== resolvedSenderName ? resolvedSenderNickname : undefined,
        senderId: resolvedSenderId,
        SenderId: resolvedSenderId,
        ownerAllowFrom: isMaster ? [resolvedSenderId] : undefined,
        OwnerAllowFrom: isMaster ? [resolvedSenderId] : undefined,
        isMaster,
        IsMaster: isMaster,
        senderIsOwner: isMaster,
        SenderIsOwner: isMaster,
        WeChatSenderRole: isMaster ? "owner" : "non-owner",
        WeChatAddressingInstruction: isMaster
            ? "This WeChat sender is the owner. Owner-style address terms are allowed."
            : "This WeChat sender is not the owner. Do not address this sender as Boss, boss, 主人, 老板, or 老大; use their senderName or a neutral address instead.",
        WeChatSenderIdentity: isGroup && resolvedSenderNickname !== resolvedSenderName
            ? `senderName="${resolvedSenderName}" is this member's group nickname (display this one); senderNickname="${resolvedSenderNickname}" is the same person's WeChat account nickname. They are ONE person, not two — never treat them as separate senders, and prefer senderName when addressing or naming them.`
            : `senderName="${resolvedSenderName}" is this member's only known name (no separate group nickname).`,
        messageId,
        originalMsgId: upstreamMessageTraceId,
        OriginalMsgId: upstreamMessageTraceId,
        original_msg_id: upstreamMessageTraceId,
        MessageSid: messageId,
        MessageSidFull: messageId,
        from: deliveryPeerId,
        From: deliveryPeerId,
        to: accountId || "default",
        To: accountId || "default",
        isGroup,
        chatType,
        ChatType: chatType,
        sessionKey,
        SessionKey: sessionKey,
        threadId: sessionChatKey,
        ThreadId: sessionChatKey,
        MessageThreadId: sessionChatKey,
        content: content || "",
        body: content || "",
        Body: content || "",
        rawBody: content || "",
        RawBody: content || "",
        bodyForAgent: content || "",
        BodyForAgent: content || "",
        bodyForCommands: commandText,
        BodyForCommands: commandText,
        commandBody: commandText,
        CommandBody: commandText,
        commandSource: isTextSlashCommand ? "text" : undefined,
        CommandSource: isTextSlashCommand ? "text" : undefined,
        commandAuthorized,
        CommandAuthorized: commandAuthorized,
        commandTurn: isTextSlashCommand
            ? {
                kind: "text-slash",
                source: "text",
                authorized: commandAuthorized,
                body: commandText,
            }
            : {
                kind: "normal",
                source: "message",
                authorized: false,
                body: commandText,
            },
        CommandTurn: isTextSlashCommand
            ? {
                kind: "text-slash",
                source: "text",
                authorized: commandAuthorized,
                body: commandText,
            }
            : {
                kind: "normal",
                source: "message",
                authorized: false,
                body: commandText,
            },
        msgId: messageId,
        MsgId: messageId,
        // Core reads exactly this key for the session origin avatar.
        ConversationAvatar: params.conversationAvatar,
        mediaPath,
        MediaPath: mediaPath,
        mediaType,
        MediaType: mediaType,
        mediaPaths: mediaPath ? [mediaPath] : undefined,
        MediaPaths: mediaPath ? [mediaPath] : undefined,
        mediaUrls: durableMediaUrl ? [durableMediaUrl] : undefined,
        MediaUrls: durableMediaUrl ? [durableMediaUrl] : undefined,
        mediaTypes: mediaType ? [mediaType] : undefined,
        MediaTypes: mediaType ? [mediaType] : undefined,
        images: mediaPath && mediaType?.startsWith("image/") ? [mediaPath] : undefined,
        Images: mediaPath && mediaType?.startsWith("image/") ? [mediaPath] : undefined,
        files: mediaPath ? [{
            path: mediaPath,
            mime: mediaType || "application/octet-stream",
            name: path.basename(mediaPath)
        }] : undefined,
        Files: mediaPath ? [{
            path: mediaPath,
            mime: mediaType || "application/octet-stream",
            name: path.basename(mediaPath)
        }] : undefined,
        msg: {
            date: Date.now(),
            chat: { id: sessionChatKey, type: chatType },
            text: content || "",
            from: { id: senderId || from, first_name: senderName || fromName || "User" },
        },
    };

    return {
        from: deliveryPeerId,
        fromName,
        content: content || "",
        accountId: accountId || "default",
        media,
        groupName,
        senderId,
        senderName,
        senderNickname,
        isGroup,
        chatType,
        isMaster,
        messageId,
        upstreamMessageTraceId,
        resolvedSenderId,
        resolvedSenderName,
        resolvedSenderNickname,
        conversationLabel,
        sessionChatKey,
        sessionKey,
        ctx,
    };
}

export function buildWechatInboundLogLine(params: {
    inbound: WechatInboundContext;
    buildMarker: string;
}): string {
    const { inbound } = params;
    const inboundTextPreview = summarizeWechatTextForLog(inbound.content);
    const inboundMediaSummary = inbound.media
        ? `media=${inbound.media.mime || inbound.media.type || "unknown"}:${inbound.media.name || inbound.media.path || "[inline]"}`
        : "";
    const conversationNameSummary = inbound.conversationLabel && inbound.conversationLabel !== inbound.from
        ? ` conversation="${summarizeWechatTextForLog(inbound.conversationLabel, 80)}"`
        : "";
    const senderNameSummary = inbound.resolvedSenderName && inbound.resolvedSenderName !== inbound.resolvedSenderId
        ? ` senderName="${summarizeWechatTextForLog(inbound.resolvedSenderName, 80)}"`
        : "";
    return (
        `[WeChat Inbound] from=${inbound.from} sender=${inbound.resolvedSenderId} ` +
        `chatType=${inbound.chatType} isMaster=${inbound.isMaster} msgId=${inbound.messageId}` +
        ` session=${inbound.sessionKey} build=${params.buildMarker}` +
        `${conversationNameSummary}` +
        `${senderNameSummary}` +
        `${inboundTextPreview ? ` text="${inboundTextPreview}"` : ""}` +
        `${inboundMediaSummary ? ` ${inboundMediaSummary}` : ""}`
    );
}
