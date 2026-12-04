import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type { resolveWechatExtensionConfig } from "./config.js";
import { markWechatBlockedReplyForSession } from "./runtime.js";
import type { WechatInboundContext } from "./inbound-context.js";
import {
    matchWechatBlockedSkillIntent,
    normalizeWechatSkillIdList,
} from "./tool-auth-policy.js";
import {
    buildWechatToolNoticeText,
    shouldSendWechatToolAuthNotice,
    type SendWechatToolAuthNotice,
    type WechatToolNoticeContext,
} from "./tool-auth-notice.js";

/**
 * 拦截结果。
 *
 * ★ 这里**不再**返回 boolean 让调用方 `return` 掉整个消息。
 *
 * 旧行为：命中被屏蔽 skill → 消息被拦死 → 模型根本不知道发生过什么
 * → 用户看到「机器人没响应」。
 *
 * 「拦截」指的是不许调用那个 skill，不是不许说话。消息要继续走到模型，
 * 由模型告诉对方这个能力用不了 —— 语气自然，也还能顺带把事办了。
 */
export type WechatBlockedSkillIntentResult =
    | { blocked: false }
    | {
          blocked: true;
          skillId: string;
          /** 追加给模型的系统提示（模型据此回话，且知道不要调用该 skill）。 */
          agentNotice: string;
      };

export function buildBlockedSkillAgentNotice(skillId: string): string {
    return [
        "[系统提示 · 工具授权]",
        `本次消息命中了被禁用的技能「${skillId}」，该技能不允许被调用。`,
        "",
        "处理要求：",
        "1. 不要尝试调用该技能，也不要假装调用成功；",
        "2. 用一句自然的话告诉对方这个能力当前不可用；",
        "3. 如果对方真正想做的事可以用别的方式完成（换个工具、直接回答），就直接去做，别只回一句「不行」；",
        "4. 回复里不要提到「系统提示」「授权」「short-circuit」这类内部字眼。",
    ].join("\n");
}

export async function maybeHandleWechatBlockedSkillIntent(params: {
    api: OpenClawPluginApi;
    bridgeConfig: ReturnType<typeof resolveWechatExtensionConfig>;
    inbound: WechatInboundContext;
    sendWechatToolAuthNotice: SendWechatToolAuthNotice;
}): Promise<WechatBlockedSkillIntentResult> {
    const { api, bridgeConfig, inbound, sendWechatToolAuthNotice } = params;
    const blockedSkills = normalizeWechatSkillIdList(bridgeConfig.toolAuthBlockedSkills);
    const blockedSkillIntent = !inbound.isMaster
        ? matchWechatBlockedSkillIntent(inbound.content, blockedSkills)
        : { matched: false as const };
    if (!blockedSkillIntent.matched || !blockedSkillIntent.skillId) {
        return { blocked: false };
    }

    const noticeContext: WechatToolNoticeContext = {
        from: inbound.from,
        accountId: inbound.accountId,
        messageId: inbound.messageId,
        chatType: inbound.chatType,
        conversationLabel: inbound.conversationLabel,
        senderId: inbound.resolvedSenderId,
        senderName: inbound.resolvedSenderName,
        skillId: blockedSkillIntent.skillId,
        content: inbound.content,
    };
    api.logger.warn(
        `[WeChat ToolAuth] Blocked skill intent (degraded to agent notice) skill=${blockedSkillIntent.skillId} ` +
        `alias=${blockedSkillIntent.alias || ""} chatType=${inbound.chatType} ` +
        `from=${inbound.from} sender=${inbound.resolvedSenderId}`,
    );
    markWechatBlockedReplyForSession({
        sessionKey: inbound.sessionKey,
        toolName: "skill-intent",
        reason: `blocked-skill-intent:${blockedSkillIntent.skillId}`,
        noticeSent: false,
    });

    // 「直接发一条拒绝文案」仍保留为可选补充（配置开启才发）。
    // 主路径是返回 agentNotice，让模型自己说 —— 语气才自然。
    if (shouldSendWechatToolAuthNotice(bridgeConfig, {
        state: "blocked",
        chatType: inbound.chatType,
    })) {
        await sendWechatToolAuthNotice(
            api,
            noticeContext,
            buildWechatToolNoticeText({
                toolName: blockedSkillIntent.skillId,
                state: "blocked",
                authContext: noticeContext,
                config: bridgeConfig,
            }),
        );
    }

    return {
        blocked: true,
        skillId: blockedSkillIntent.skillId,
        agentNotice: buildBlockedSkillAgentNotice(blockedSkillIntent.skillId),
    };
}
