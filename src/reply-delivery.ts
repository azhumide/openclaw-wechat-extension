import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { dispatchChannelInboundTurn } from "openclaw/plugin-sdk/channel-inbound";
// 官方 reply-runtime 子路径（官方渠道同款直连；弃用面 runtime.channel.reply.* 已移出本插件）。
import { finalizeInboundContext } from "openclaw/plugin-sdk/reply-runtime";
import { resolveWechatExtensionConfig } from "./config.js";
import type { WechatInboundContext } from "./inbound-context.js";
import type { WechatIngressLifecycle } from "./inbound-ingress.js";
import { createWechatReplyFinalBuffer } from "./reply-final-buffer.js";
import {
    collectWechatReplyMediaCandidates,
    extractWechatReplyTextAndBareMedia,
} from "./reply-media-candidates.js";
import { createWechatReplyMediaState } from "./reply-media-state.js";
import {
    sendWechatFallbackPartialReplyText,
    sendWechatReplyPayloadMedia,
    sendWechatReplyTextWithInlineMedia,
} from "./reply-send.js";
import {
    appendWechatCumulativeSentText,
    buildWechatReplyPayloadPreviews,
    deriveWechatIncrementalReplyText,
    isWechatReplyTextRedundantByWhitespace,
    mergeWechatReplyTurnText,
    normalizeWechatReplyTextForDelivery,
    readWechatPartialReplyText,
    readWechatReplyFinalErrorText,
    readWechatReplyIncomingText,
} from "./reply-text.js";
import { getWechatBlockedReplyForSession } from "./runtime.js";
import { renderWechatInteractiveFallback } from "./interactive-fallback.js";
import {
    redactWechatTextForLogs,
    rewriteWechatNonOwnerAddressing,
    stripFalseWechatMediaFailureSuffix,
    summarizeWechatTextForLog,
} from "./text.js";
import {
    shouldSuppressWechatToolFailureSummary,
} from "./tool-log.js";
import {
    createWechatBlockedLocalAttachmentNotifier,
    type SendWechatToolAuthNotice,
} from "./tool-auth-notice.js";

/**
 * Map the durable ingress claim lifecycle onto the core turn-adoption surface.
 *
 * 这里不 import 官方 `bindIngressLifecycleToReplyOptions`，因为插件测试替身
 * 只提供 channel-outbound 的旧导出；这个映射就是官方实现的同构版本，字段
 * 必须保持一致，否则核心不会在 turn 接纳后 tombstone ingress claim。
 */
function bindIngressLifecycleToReplyOptions(lifecycle: WechatIngressLifecycle) {
    return {
        turnAdoptionLifecycle: {
            admission: "exclusive" as const,
            onAdopted: lifecycle.onAdopted,
            onDeferred: lifecycle.onDeferred,
            onDeferredHeartbeat: lifecycle.onDeferredHeartbeat,
            deferredHeartbeatIntervalMs: lifecycle.deferredHeartbeatIntervalMs,
            onAbandoned: lifecycle.onAbandoned,
            onDropped: lifecycle.onDropped,
            abortSignal: lifecycle.abortSignal,
        },
    };
}

function isWechatGroupMessageToolOnly(cfg: any, chatType: string): boolean {
    if (chatType !== "group") {
        return false;
    }
    const visibleReplies = cfg?.messages?.groupChat?.visibleReplies;
    return visibleReplies === "message_tool" || visibleReplies === false;
}

export async function dispatchWechatReplyForInbound(params: {
    api: OpenClawPluginApi;
    runtime: OpenClawPluginApi["runtime"];
    cfg: any;
    inbound: WechatInboundContext;
    sendWechatToolAuthNotice: SendWechatToolAuthNotice;
    turnAdoptionLifecycle?: WechatIngressLifecycle;
}): Promise<void> {
    const {
        api,
        runtime,
        cfg,
        inbound,
        sendWechatToolAuthNotice,
        turnAdoptionLifecycle,
    } = params;
    const {
        accountId,
        chatType,
        ctx,
        from,
        isMaster,
        messageId,
        resolvedSenderId,
        resolvedSenderName,
        sessionKey,
        sessionChatKey,
        upstreamMessageTraceId,
    } = inbound;
    const groupMessageToolOnly = isWechatGroupMessageToolOnly(cfg, chatType);

    let cumulativeSentText = "";
    let turnTextSeen = "";
    let sawFinalErrorPayload = false;
    let finalErrorPayloadSummary = "";
    let localAttachmentBlockedThisTurn = false;
    let suppressedNaturalReplyAfterAuthBlock = false;
    let interactiveFallbackSent = false;
    const finalBuffer = createWechatReplyFinalBuffer();
    const replyMediaDispatchId = upstreamMessageTraceId || messageId;
    const mediaState = createWechatReplyMediaState({
        api,
        cfg,
        from,
        messageId,
        accountId,
        sessionKey,
        replyMediaDispatchId,
        upstreamMessageTraceId,
    });

    // P0 契约：投递回调的返回值决定核心如何给本次投递记账
    // (src/channels/turn/lifecycle.ts 的 settlePendingFinalDelivery)。
    // 裸 return(undefined) 会被核心记为「已投递」——即使实际什么都没发。
    // 因此每个出口都必须显式声明自己的语义。
    const suppressWechatDelivery = (): any => ({
        visibleReplySent: false,
        suppression: { reason: "no_visible_result" },
    });
    // 延后/未确认：内容将在本回合稍后投递（或投递结果无回执 id）。
    // 核心把 adapter_returned_no_identity 记为 "unknown"（pending），不计入已投递。
    const deferWechatDelivery = (): any => ({
        visibleReplySent: false,
        suppression: { reason: "adapter_returned_no_identity" },
    });

    const deliverWechatReply = async (...args: any[]) => {
        if (groupMessageToolOnly) {
            // 群聊 message_tool 模式：message 工具是唯一可见回复出口。
            // 核心若仍回调自动投递（历史 final/partial），直接声明未发送，
            // 避免“海报已发到群里”这类收尾文本被二次发出。
            return suppressWechatDelivery();
        }
        const bridgeConfig = resolveWechatExtensionConfig(cfg, api.logger);
        const replyAuthContext = {
            from,
            senderId: resolvedSenderId,
            isMaster,
        };
        const notifyBlockedLocalAttachmentOnce = createWechatBlockedLocalAttachmentNotifier({
            api,
            bridgeConfig,
            chatType,
            from,
            accountId,
            messageId,
            sendWechatToolAuthNotice,
        });
        const notifyBlockedLocalAttachment = async () => {
            localAttachmentBlockedThisTurn = true;
            await notifyBlockedLocalAttachmentOnce();
        };
        api.logger.info(`[WeChat Debug] DELIVER ARGS: ${args.length}, TYPES: ${args.map(a => typeof a)}`);

        // OpenClaw dispatcher arguments order: (payload, info)
        const payload = (typeof args[0] === "object" && args[0] !== null) ? args[0] : {};
        const info = (args.length > 1 && typeof args[1] === "object") ? args[1] : {};
        if (info.kind === "final" && payload?.isError === true) {
            sawFinalErrorPayload = true;
            const errorText = readWechatReplyFinalErrorText(payload);
            finalErrorPayloadSummary = summarizeWechatTextForLog(errorText || "final-error-payload", 120);
            const finalErrorSuppression = shouldSuppressWechatToolFailureSummary({
                payload,
                text: errorText,
                cumulativeSentText,
            });
            if (finalErrorSuppression.matched) {
                api.logger.warn?.(
                    `[WeChat] Suppressing final error payload reason=${finalErrorSuppression.reason} ` +
                    `session=${sessionKey} error="${finalErrorPayloadSummary}"`,
                );
                // 有意不发：工具失败摘要不应作为可见回复。必须显式告知核心，
                // 裸 return(undefined) 会被核心记为「已投递」。
                return suppressWechatDelivery();
            }
        }
        if (info.kind === "final" && !finalBuffer.isFlushing) {
            // 【方案 A】final 就地投递：缓冲本次 final 后**立即**在本次调用栈内 flush。
            // 真实发送与结果返回都发生在核心结算之前 → 核心拿到真实结果，
            // 而不是被喂一个「已投递」的假账（旧实现 `buffer + return` 的问题）。
            //
            // 合并/去重语义不变：flush 复用原有契约（回调期间 `isFlushing` 为真，
            // 于是上面的 final 分支被跳过，进入真正的发送逻辑）。
            //
            // 不能改用核心的 `finalization`：核心在 dispatchChannelInboundTurn 返回
            // **之前**就 await 它，而旧 flush 在返回**之后** → 会永久挂死。
            finalBuffer.buffer(args);
            const flushedResult = await flushBufferedFinalReply();
            return flushedResult ?? deferWechatDelivery();
        }
        const usePayloadOnlyText = info.kind === "final" && finalBuffer.isFlushing;

        if (!interactiveFallbackSent) {
            const interactiveText = renderWechatInteractiveFallback({
                payload,
                sessionKey,
                senderId: resolvedSenderId,
            });
            if (interactiveText) {
                interactiveFallbackSent = true;
                payload.text = interactiveText;
                payload.presentation = undefined;
                payload.interactive = undefined;
            }
        }

        // Track all text seen in this specific turn across all dispatcher calls
        // Read-only here, updates belong to onPartialReply
        const currentIncomingText = readWechatReplyIncomingText(args, payload);
        if (currentIncomingText && !usePayloadOnlyText) {
            turnTextSeen = mergeWechatReplyTurnText(turnTextSeen, currentIncomingText);
        }

        api.logger.info(
            `[WeChat Debug] Kind=${info.kind || "unknown"}, ` +
            `SeenLen=${usePayloadOnlyText ? currentIncomingText.length : turnTextSeen.length}, ` +
            `Payload: ${buildWechatReplyPayloadPreviews(payload).join(" | ")}`,
        );

        const rawFullText = usePayloadOnlyText ? currentIncomingText : turnTextSeen;
        const fullTextResult = normalizeWechatReplyTextForDelivery({
            text: rawFullText,
            stage: "full",
            logger: api.logger,
            bridgeConfig,
        });
        if (fullTextResult.shouldSkip) {
            return suppressWechatDelivery();
        }
        const fullText = fullTextResult.text;
        const blockedReply = typeof sessionKey === "string"
            ? getWechatBlockedReplyForSession(sessionKey)
            : undefined;

        // Deduplication logic:
        // 1. Identify new text relative to what we've already sent in this turn.
        // 2. Identify new media URLs.
        let newText = deriveWechatIncrementalReplyText(fullText, cumulativeSentText);
        const normalizedNewText = normalizeWechatReplyTextForDelivery({
            text: newText,
            stage: "incremental",
            logger: api.logger,
            bridgeConfig,
        });
        if (normalizedNewText.shouldSkip) {
            return suppressWechatDelivery();
        }
        newText = normalizedNewText.text;
        const redundantToolFailureSummary = shouldSuppressWechatToolFailureSummary({
            payload,
            text: newText,
            cumulativeSentText,
        });
        if (redundantToolFailureSummary.matched) {
            api.logger.info(
                `[WeChat] Skipping redundant tool failure summary stage=incremental reason=${redundantToolFailureSummary.reason} text="${summarizeWechatTextForLog(redactWechatTextForLogs(newText, bridgeConfig), 160)}"`,
            );
            return suppressWechatDelivery();
        }

        const extractedBareMedia = extractWechatReplyTextAndBareMedia({
            text: newText,
            workspaceBase: bridgeConfig.workspaceBase,
        });
        let textToProcess = rewriteWechatNonOwnerAddressing(extractedBareMedia.text, {
            isMaster,
            senderName: resolvedSenderName,
        });
        if (mediaState.hasAnySentMedia() && textToProcess) {
            const sanitizedText = stripFalseWechatMediaFailureSuffix(textToProcess);
            if (sanitizedText.stripped) {
                api.logger.info(
                    `[WeChat] Suppressed false media failure suffix after successful media send stage=${info.kind}`,
                );
                textToProcess = sanitizedText.text;
            }
        }

        // [Crucial Check] If we already sent this exact line, skip it
        // Normalize whitespace before comparison to catch block vs final formatting differences
        if (isWechatReplyTextRedundantByWhitespace({ cumulativeSentText, text: textToProcess })) {
            api.logger.info(`[WeChat] Skipping redundant ${info.kind} text (ws-normalized match): "${textToProcess.trim().substring(0, 30)}..."`);
            textToProcess = "";
        }

        const allMedia = await collectWechatReplyMediaCandidates({
            payload,
            bareMediaPaths: extractedBareMedia.mediaPaths,
            logger: api.logger,
            resolveDedupKey: mediaState.resolveMediaDedupKey,
            authContext: replyAuthContext,
            config: bridgeConfig,
            from,
            chatType,
            resolvedSenderId,
            notifyBlockedLocalAttachment,
        });

        if (localAttachmentBlockedThisTurn) {
            suppressedNaturalReplyAfterAuthBlock = true;
            api.logger.info(
                `[WeChat] Suppressing model reply after tool-auth block sessionKey=${sessionKey} ` +
                `reason=non-owner-local-file tool=${blockedReply?.toolName || ""} localAttachmentBlocked=true`,
            );
            return suppressWechatDelivery();
        }

        const hasNewMedia = mediaState.hasNewMediaCandidates(allMedia);
        const isMediaOnlyBlock = info.kind === "block" && !textToProcess && hasNewMedia;
        if (isMediaOnlyBlock) {
            const bufferedMediaCount = mediaState.bufferUnsentMediaOnlyBlock(allMedia);
            if (bufferedMediaCount > 0) {
                api.logger.info(
                    `[WeChat] Buffered media-only block count=${bufferedMediaCount} waitMs=${mediaState.pendingBlockMediaDelayMs}`,
                );
                // 延后投递：留一个短窗口等后续文本到达，好把媒体合并进同一次投递。
                // 但**不能**只返回「不确定」——那会让核心永远看不见这次投递（零投递告警）。
                // 用官方的 `finalization` 机制把**最终结果的所有权**交给核心：
                // 核心会 await 这个承诺，并用 resolve 出的字段覆盖记账。
                // 结算责任落在 mediaState 的四条出口上（定时器到时 / 被文本合并 /
                // 无媒可发 / 发送失败）—— 任何一条漏掉都会让核心永久等待。
                return {
                    visibleReplySent: false,
                    finalization: mediaState.beginMediaOnlyDeferral(),
                };
            }
        }

        if (textToProcess) {
            const pendingMediaMergeCount = mediaState.mergePendingBlockMediaInto(allMedia);
            if (pendingMediaMergeCount > 0) {
                api.logger.info(
                    `[WeChat] Merging buffered media-only block into text reply count=${pendingMediaMergeCount} kind=${info.kind || "unknown"}`,
                );
            }
        }

        // Regex-based media parsing also contributes to sentMediaKeys
        // We'll process the full text if it's the first time,
        // or just the newText if it's incremental.
        if (!textToProcess && !hasNewMedia) {
            api.logger.info(
                `[WeChat] Skipping redundant ${info.kind} reply (no new text/media)`,
            );
            return suppressWechatDelivery();
        }

        const logText = redactWechatTextForLogs(textToProcess, bridgeConfig).substring(0, 50).replace(/\n/g, "\\n");
        api.logger.info(`[WeChat] Delivering reply to ${from} (${chatType}): text="${logText}...", kind=${info.kind}`);

        await sendWechatReplyTextWithInlineMedia({
            text: textToProcess,
            payload,
            cfg,
            mediaState,
            logger: api.logger,
            bridgeConfig,
            replyAuthContext,
            from,
            chatType,
            resolvedSenderId,
            messageId,
            upstreamMessageTraceId,
            accountId,
            notifyBlockedLocalAttachment,
        });

        // Process explicit media urls from payload
        await sendWechatReplyPayloadMedia({
            mediaCandidates: allMedia,
            mediaState,
        });

        // Update turn state - ONLY text, NO placeholders
        if (textToProcess) {
            cumulativeSentText = appendWechatCumulativeSentText({
                cumulativeSentText,
                textToProcess,
            });
        }

        // 真实投递已完成：显式回报成功，供核心记账与观察者使用。
        return { visibleReplySent: true, content: textToProcess };
    };

    // 【方案 A】把缓冲的 final 就地投递，并把真实结果回传给核心。
    // 返回 undefined 表示没有待投递内容（flush 未触发回调）。
    //
    // 复用的是原有的 `finalBuffer.flush` 契约：它在调用回调期间把 `isFlushing` 置真，
    // 于是 `deliverWechatReply` 里那个 `info.kind === "final" && !isFlushing` 分支会
    // 被跳过、转而走真正的发送逻辑（`usePayloadOnlyText` 为真）。合并/去重语义不变。
    const flushBufferedFinalReply = async (): Promise<any> => {
        let deliveredResult: any;
        const flushed = await finalBuffer.flush(async (finalReplyArgs) => {
            api.logger.info(
                `[WeChat] Flushing buffered final reply in-call session=${sessionKey} ` +
                `trace=${replyMediaDispatchId} bufferedFinals=${finalBuffer.count}`,
            );
            deliveredResult = await deliverWechatReply(...finalReplyArgs);
        });
        return flushed ? deliveredResult : undefined;
    };

    // 旧的 `runtime.channel.reply.createReplyDispatcherWithTyping` 面已进官方弃用名单，
    // 且原用法有误：`...baseDispatcher` 摊平的是 { dispatcher, replyOptions, markDispatchIdle,
    // markRunComplete } —— 四个都不是 ChannelTurnDispatcherOptions 的合法键（合法形状是
    // ReplyDispatcherWithTypingOptions 的字段），核心侧其实一个都没消费。
    // 迁移后不再自行构造 dispatcher：不传 dispatcherOptions 时核心按默认派发管线执行，
    // 与官方 feishu/matrix 等渠道的用法一致。

    const dispatchTurn = await dispatchChannelInboundTurn({
        cfg,
        channel: "wechat",
        accountId,
        route: {
            agentId: "main",
            sessionKey,
        },
        ctxPayload: finalizeInboundContext(ctx) as any,
        // 把 durable ingress 的 claim 生命周期交给核心：核心在 turn 被接纳时
        // 调 onAdopted，队列才会 tombstone 这条事件。之前这里没传，事件永远
        // 停在 claim→adoption，300s 后被判 handler-timeout 并重试，同一个
        // 任务就会被反复执行。
        ...(turnAdoptionLifecycle
            ? bindIngressLifecycleToReplyOptions(turnAdoptionLifecycle)
            : {}),
        // DB 启动检查期记录会拒绝；官方渠道用这个退避重试让慢启动期间的消息不丢。
        sessionInitRetry: {
            delaysMs: [250, 1_000, 2_500],
        },
        record: {
            updateLastRoute: {
                sessionKey,
                channel: "wechat",
                // 私聊的 `from` 是桥接投递别名（如 azhumideo），不是稳定的
                // 会话 peer；把它写进 lastRoute 会让核心为该别名新建/复用
                // 一个 direct 会话。`sessionChatKey` 在私聊是 wxid、群聊是
                // chatroom id，才是唯一的归属键。
                to: sessionChatKey,
                accountId,
                threadId: sessionChatKey,
            },
            onRecordError: (err) => {
                api.logger.warn?.(
                    `[WeChat] Failed to record inbound session route session=${sessionKey} err=${String(err)}`,
                );
            },
        },
        // 标准 direct 分支（路径 ②）：核心在调用本回调前已完成 payload 准备并跑过
        // `message_sending`，所以 `message_sending` 的唯一拥有者是核心。
        // 原用的 provider funnel 是官方定义的 "exceptional" 路径，会跳过核心钩子，
        // 并要求插件自行履行三项义务（授权发送断言 / 派发提交 / 绑定待决投递）——
        // 本插件一项未履行，故改走标准分支。
        delivery: {
            deliver: deliverWechatReply,
            onError: async (err) => {
                api.logger.warn?.(
                    `[WeChat] Reply delivery failed session=${sessionKey} err=${String(err)}`,
                );
            },
        },
        replyOptions: {
            // 群聊 visibleReplies=message_tool 时，最终可见文本必须由 message 工具发；
            // 这里若硬编码 automatic，会在工具已发海报/文字后又把“已发送到群里”的
            // 收尾文本再发一遍。让核心按配置解析：群聊 message_tool_only、私聊 automatic。
            sourceReplyDeliveryMode: groupMessageToolOnly ? "message_tool_only" : "automatic",
            onPartialReply: (payload) => {
                const txt = readWechatPartialReplyText(payload);
                if (txt) {
                    // 使用智能重叠合并，防止 AI 重复输出前缀导致的翻倍
                    turnTextSeen = mergeWechatReplyTurnText(turnTextSeen, txt);
                }
            }
        }
    });
    const dispatchResult = dispatchTurn.dispatchResult;

    // 【方案 A】回合末不再 flush final：final 已在 `deliverWechatReply` 内就地投递
    // 并回传真实结果。此处若再 flush 会把投递推迟到核心结算之后（核心看不见），
    // 且与就地投递重复。

    // [Fallback] Flush any remaining buffered media that was never merged into a text reply
    if (mediaState.hasPendingBlockMedia()) {
        await mediaState.flushPendingBlockMediaPaths("post-dispatch-settle");
    }

    if (suppressedNaturalReplyAfterAuthBlock) {
        api.logger.info(
            `[WeChat] Skipping fallback partial reply after tool-auth block session=${sessionKey} ` +
            `trace=${replyMediaDispatchId}`,
        );
    } else if (groupMessageToolOnly) {
        // 群聊 message_tool 模式：可见文本由 message 工具负责；不要再从
        // onPartialReply 的收尾文本兜底发送，否则会在工具消息后再补一条
        // “已发送到群里 / 海报已发到群里”之类的重复收尾。
    } else {
        cumulativeSentText = await sendWechatFallbackPartialReplyText({
            turnTextSeen,
            cumulativeSentText,
            sawFinalErrorPayload,
            finalErrorPayloadSummary,
            mediaWasSent: mediaState.hasAnySentMedia(),
            isMaster,
            senderName: resolvedSenderName,
            logger: api.logger,
            sessionKey,
            from,
            messageId,
            upstreamMessageTraceId,
            accountId,
            cfg,
        });
    }

    api.logger.info(
        `[WeChat Debug] Dispatch settled session=${sessionKey} trace=${replyMediaDispatchId} queuedFinal=${dispatchResult?.queuedFinal ? "true" : "false"} ` +
        `counts=${JSON.stringify(dispatchResult?.counts || {})} cumulativeTextLen=${cumulativeSentText.length} ` +
        `sentMedia=${mediaState.sentMediaCount} pendingMedia=${mediaState.pendingBlockMediaCount}`,
    );
}
