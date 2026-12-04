/**
 * Conversation avatar resolution for the WeChat channel.
 *
 * Core renders `ConversationAvatar` from the session origin, but only accepts a
 * `media://inbound/<id>` reference (`src/gateway/channel-avatar-http.ts` calls
 * `resolveInboundMediaReference`, which parses nothing else). So the profile
 * picture has to land in the core media store before the inbound context is
 * built.
 *
 * Data source: the bridge serves `/api/contacts/avatar/<wxid>` signed with the
 * same HMAC scheme as bridge media. It answers 302 to the WeChat CDN for group
 * members we already know about, a JPEG for the bot's own accounts, and 404
 * otherwise.
 *
 * Guard rails mirror the official Telegram resolver: short fetch timeout, a
 * 128-entry LRU, a 5 minute TTL, and a hard byte cap. Every failure is silent —
 * an avatar must never cost the user their message.
 */

import { createHash, createHmac } from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

const AVATAR_TTL_MS = 5 * 60_000;
const AVATAR_MAX_ENTRIES = 128;
const AVATAR_MAX_BYTES = 256 * 1024;
const AVATAR_FETCH_TIMEOUT_MS = 4_000;
const AVATAR_TTL_SECONDS = 30 * 60;

type CacheEntry = { expiresAt: number; uri?: string };
const cache = new Map<string, CacheEntry>();
const pending = new Set<string>();

export type WechatAvatarConfig = {
    /** Bridge HTTP base, e.g. http://10.10.10.80:9090 */
    bridgeBaseUrl?: string;
    /** Shared secret used to sign the avatar URL (bridge-media access token). */
    avatarToken?: string;
    logger?: OpenClawPluginApi["logger"];
};

function pruneCache(): void {
    const now = Date.now();
    for (const [key, entry] of cache) {
        if (entry.expiresAt <= now) cache.delete(key);
    }
    // Map preserves insertion order; drop the oldest until under the cap.
    while (cache.size > AVATAR_MAX_ENTRIES) {
        const oldest = cache.keys().next();
        if (oldest.done) break;
        cache.delete(oldest.value);
    }
}

/** Same algorithm the bridge uses for bridge-media URLs. */
export function signAvatarUrl(
    wxid: string,
    expiresAt: number,
    accessToken: string,
): string {
    return createHmac("sha256", accessToken)
        .update(`avatar:${wxid}:${expiresAt}`)
        .digest("hex");
}

export function buildAvatarUrl(params: {
    bridgeBaseUrl: string;
    token: string;
    wxid: string;
    now?: number;
}): string {
    const base = params.bridgeBaseUrl.replace(/\/+$/, "");
    const expires = Math.floor((params.now ?? Date.now()) / 1000) + AVATAR_TTL_SECONDS;
    const sig = signAvatarUrl(params.wxid, expires, params.token);
    return `${base}/api/contacts/avatar/${encodeURIComponent(params.wxid)}?expires=${expires}&sig=${sig}`;
}

/**
 * Resolve the peer's avatar to a core-store URI.
 *
 * Returns `undefined` on any failure — callers must treat a missing avatar as
 * normal, never as an error.
 */
export async function resolveWechatConversationAvatar(params: {
    wxid: string;
    config: WechatAvatarConfig;
}): Promise<string | undefined> {
    const wxid = (params.wxid ?? "").trim();
    const { bridgeBaseUrl, avatarToken, logger } = params.config;
    if (!wxid || !bridgeBaseUrl || !avatarToken) return undefined;

    const cached = cache.get(wxid);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.uri;
    }
    // A resolver already in flight for this peer: don't stack requests.
    if (pending.has(wxid) || pending.size >= AVATAR_MAX_ENTRIES) {
        return cached?.uri;
    }
    pending.add(wxid);

    try {
        const url = buildAvatarUrl({ bridgeBaseUrl, token: avatarToken, wxid });
        const response = await fetch(url, {
            redirect: "follow",
            signal: AbortSignal.timeout(AVATAR_FETCH_TIMEOUT_MS),
        });
        if (!response.ok) {
            // 404 just means we have no portrait for this peer yet.
            cache.set(wxid, { expiresAt: Date.now() + AVATAR_TTL_MS });
            return undefined;
        }
        const contentType = response.headers.get("content-type") || "image/jpeg";
        if (!contentType.startsWith("image/")) {
            cache.set(wxid, { expiresAt: Date.now() + AVATAR_TTL_MS });
            return undefined;
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.byteLength === 0 || buffer.byteLength > AVATAR_MAX_BYTES) {
            cache.set(wxid, { expiresAt: Date.now() + AVATAR_TTL_MS });
            return undefined;
        }

        // Lazy import so a missing SDK surface degrades instead of breaking load.
        const { saveMediaBuffer } = (await import("openclaw/plugin-sdk/media-store")) as any;
        if (typeof saveMediaBuffer !== "function") {
            cache.set(wxid, { expiresAt: Date.now() + AVATAR_TTL_MS });
            return undefined;
        }
        const saved = await saveMediaBuffer(buffer, contentType, "inbound", AVATAR_MAX_BYTES, `${wxid}.jpg`);
        if (!saved?.id) {
            cache.set(wxid, { expiresAt: Date.now() + AVATAR_TTL_MS });
            return undefined;
        }
        const uri = `media://inbound/${encodeURIComponent(String(saved.id))}`;
        pruneCache();
        cache.set(wxid, { expiresAt: Date.now() + AVATAR_TTL_MS, uri });
        return uri;
    } catch (err: any) {
        logger?.debug?.(`[WeChat] avatar resolve skipped for ${wxid}: ${err?.message || err}`);
        cache.set(wxid, { expiresAt: Date.now() + AVATAR_TTL_MS });
        return undefined;
    } finally {
        pending.delete(wxid);
    }
}

/** Test/ops hook: drop all cached avatar entries. */
export function clearWechatAvatarCache(): void {
    cache.clear();
    pending.clear();
}

/** Test hook: expose the cache size without leaking entries. */
export function wechatAvatarCacheSize(): number {
    return cache.size;
}

/** Stable short hash used when an avatar reference needs a revision tag. */
export function avatarRevision(reference: string): string {
    return createHash("sha256").update(reference).digest("base64url").slice(0, 12);
}
