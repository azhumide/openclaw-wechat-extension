#!/usr/bin/env node
/**
 * Regenerate the manifest config schemas from the single TypeScript source.
 *
 * The runtime validates plugin config against `openclaw.plugin.json`, while the
 * CLI/entry path reads `wechatChannelConfigSchema` from src. Keeping two hand
 * copied JSON blobs in the manifest is how 20 tool-auth keys silently went
 * missing. Run this before every build; the contract test asserts they match.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { wechatChannelConfigSchema } from "../src/channel-config-schema.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = join(root, "openclaw.plugin.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const schema = structuredClone(wechatChannelConfigSchema.schema);

manifest.configSchema = schema;
manifest.channelConfigs = manifest.channelConfigs ?? {};
manifest.channelConfigs.wechat = {
    ...(manifest.channelConfigs.wechat ?? {}),
    schema: structuredClone(schema),
};

writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 4)}\n`);
console.log(
    `[wechat] synced manifest schemas from src/channel-config-schema.ts (${Object.keys(schema.properties ?? {}).length} keys)`,
);
