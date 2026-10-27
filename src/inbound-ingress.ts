/**
 * Durable inbound ingress for the WeChat bridge.
 *
 * Mirrors what the bundled channels (telegram, discord, slack, googlechat, ...)
 * get from `openclaw/plugin-sdk/channel-ingress-runtime`:
 *
 *   1. a WS frame is written to a durable queue *before* any agent work starts
 *      (`receive`), so a bridge drop, plugin turnover or process restart cannot
 *      lose an admitted message;
 *   2. delivery runs through the shared monitor, which retries eight times and
 *      then parks the row in the dead-letter store instead of dropping it;
 *   3. the shared monitor dispatches outside the gateway root-work admission
 *      scope, so a slow WeChat turn no longer counts toward plugin retirement
 *      drain windows (that coupling is what starved memory-core into forced
 *      retirement).
 *
 * The legacy path (`await onInboundMessage(...)` straight from the socket
 * callback) is kept as a fallback when the host does not expose an ingress
 * queue, so this plugin still works on older cores.
 */

import {
    createStandardRawEventIngressMonitor,
    type StandardRawEventIngressMonitor,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
    createChannelIngressError,
    type ChannelIngressMonitorDeliveryResult,
    type ChannelIngressMonitorLifecycle,
} from "openclaw/plugin-sdk/channel-outbound";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

export type WechatIngressPayload = {
    version: 1;
    rawEvent: string;
};

export type WechatIngressBody = Record<string, any>;

export type WechatIngressLifecycle = Omit<
    ChannelIngressMonitorLifecycle,
    "onAdoptionFinalizing"
>;

export type WechatIngressDispatch = (
    body: WechatIngressBody,
    lifecycle: WechatIngressLifecycle,
) =>
    | Promise<ChannelIngressMonitorDeliveryResult | void>
    | ChannelIngressMonitorDeliveryResult
    | void;

const WechatIngressPermanentError = createChannelIngressError<
    "invalid-event" | "missing-identity"
>("WechatIngressPermanentError", { withReason: true });

/**
 * Identity for the durable row. The bridge sends `msg_id` (snake_case, from
 * aibot's `forward_to_peer`); accept the camelCase spelling too so a host-side
 * rename cannot silently drop every inbound frame.
 *
 * A frame without identity is refused rather than assigned a random key —
 * otherwise a replay after restart would double-deliver the same message.
 */
function inspectWechatIngressEvent(
    raw: WechatIngressBody,
): { eventId: string; laneKey: string } | null {
    const candidates = [raw?.msg_id, raw?.msgId, raw?.MsgId];
    let msgId = "";
    for (const candidate of candidates) {
        if (typeof candidate === "string" && candidate.trim()) {
            msgId = candidate.trim();
            break;
        }
        if (typeof candidate === "number" && Number.isFinite(candidate)) {
            msgId = String(candidate);
            break;
        }
    }
    if (!msgId) {
        return null;
    }
    const from = typeof raw?.from === "string" ? raw.from.trim() : "";
    return { eventId: msgId, laneKey: from ? `wechat:${from}` : "wechat:unknown" };
}

/**
 * Media arrives base64-inline. Keep it out of the durable row so the ingress
 * store does not balloon; `resolveWechatInboundMedia` re-fetches from the
 * bridge when the field is absent.
 */
function serializeWechatIngressEvent(raw: WechatIngressBody): string {
    const media = raw?.media;
    const durable: WechatIngressBody =
        media && typeof media === "object" && typeof (media as any).data === "string"
            ? { ...raw, media: { ...(media as object), data: undefined, __dataDropped: true } }
            : { ...raw };
    const serialized = JSON.stringify(durable);
    if (typeof serialized !== "string") {
        throw new WechatIngressPermanentError(
            "invalid-event",
            "WeChat inbound frame cannot be serialized.",
        );
    }
    return serialized;
}

function deserializeWechatIngressEvent(
    rawEvent: string,
    claimedId: string,
): WechatIngressBody {
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawEvent);
    } catch (error) {
        throw new WechatIngressPermanentError(
            "invalid-event",
            `WeChat ingress row ${claimedId} contains invalid JSON.`,
            { cause: error },
        );
    }
    if (!parsed || typeof parsed !== "object") {
        throw new WechatIngressPermanentError(
            "invalid-event",
            `WeChat ingress row ${claimedId} is not an object.`,
        );
    }
    return parsed as WechatIngressBody;
}

type WechatHostRuntime = {
    openChannelIngressQueue?: <T>(options?: { accountId?: string; stateDir?: string }) => any;
    /** The host hangs ingress queue access off `runtime.state`, not the root. */
    state?: {
        openChannelIngressQueue?: <T>(options?: {
            accountId?: string;
            stateDir?: string;
        }) => any;
        resolveStateDir?: () => string;
    };
};

/**
 * The host exposes ingress queues on `runtime.state`; older cores have nothing.
 * Accept either location so this works across host versions.
 */
function resolveIngressQueueOpener(
    runtime: WechatHostRuntime,
): WechatHostRuntime["openChannelIngressQueue"] | undefined {
    if (typeof runtime.openChannelIngressQueue === "function") {
        return runtime.openChannelIngressQueue;
    }
    const fromState = runtime.state?.openChannelIngressQueue;
    return typeof fromState === "function" ? fromState : undefined;
}

export type WechatIngressMonitor = StandardRawEventIngressMonitor<
    WechatIngressBody,
    unknown,
    { eventId: string; laneKey: string } | null
>;

/**
 * Returns a monitor when the host exposes a durable ingress queue, else null so
 * the caller falls back to the legacy direct dispatch.
 */
export function createWechatIngressMonitor(options: {
    api: OpenClawPluginApi;
    accountId: string;
    dispatch: WechatIngressDispatch;
    abortSignal?: AbortSignal;
}): WechatIngressMonitor | null {
    const runtime = (options.api.runtime ?? {}) as WechatHostRuntime;
    const openQueue = resolveIngressQueueOpener(runtime);
    const logger = options.api.logger;

    if (typeof openQueue !== "function") {
        logger.warn?.(
            "[WeChat Ingress] Host exposes no openChannelIngressQueue; using legacy in-memory dispatch (no durable queue, no retry).",
        );
        return null;
    }

    return createStandardRawEventIngressMonitor<
        WechatIngressBody,
        unknown,
        { eventId: string; laneKey: string } | null
    >({
        queue: () => openQueue<WechatIngressPayload>({ accountId: options.accountId }),
        inspect: inspectWechatIngressEvent,
        payload: {
            serialize: (raw) => serializeWechatIngressEvent(raw),
            deserialize: (rawEvent, { claim }) =>
                deserializeWechatIngressEvent(rawEvent, claim.id),
            createClaimError: (kind, claim) =>
                new WechatIngressPermanentError(
                    "invalid-event",
                    kind === "invalid-version"
                        ? `WeChat ingress row ${claim.id} has an invalid payload.`
                        : `WeChat ingress row ${claim.id} has invalid message identity.`,
                ),
        },
        deliver: (rawEvent, lifecycle) =>
            // `rawEvent` arrives already deserialized by the shared monitor; the
            // lifecycle object carries the claim/abort context for this turn.
            options.dispatch(rawEvent as WechatIngressBody, lifecycle),
        drain: {
            resolveNonRetryableFailure: (error) => {
                if (error instanceof WechatIngressPermanentError) {
                    return { reason: error.reason, message: error.message };
                }
                return null;
            },
            onLog: (message) => logger.warn?.(`[WeChat Ingress] ${message}`),
        },
        ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
        createStoppedError: () => new Error("WeChat ingress is stopped."),
        onError: (error) =>
            logger.error?.(`[WeChat Ingress] drain failed: ${formatErrorMessage(error)}`),
        classifyAdmissionError: (error) =>
            error instanceof WechatIngressPermanentError ? error.message : undefined,
    });
}
