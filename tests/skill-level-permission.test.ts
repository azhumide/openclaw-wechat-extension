/**
 * 技能级权限：靠「实际执行了哪个技能的脚本」判定，不靠猜消息文本。
 *
 * ## 两处同名逻辑，只有一个是对的
 *
 * `toolAuthBlockedSkills` 被用在两个地方：
 *
 *   ① blocked-skill-intent.ts（消息入口）—— 按消息正文子串匹配
 *      hengli-qunfang-api 被拆成 hengli / qunfang / api；
 *      用户消息里的密码 `Bajie@2026a2api` 含 "api" → 整条消息被拦。
 *      既误伤（夹在别的词里也算），也漏拦（不提名字就绕过）。
 *
 *   ② tool-auth-before-hook.ts:439（工具执行时）—— 按命令里的技能路径判定
 *      模型真跑 `python3 ~/.openclaw/skills/<skill>/scripts/x.py` 时，
 *      解析出 skillId，命中名单就拒绝。
 *
 * ② 才是「谁可以用哪个技能」的正确实现，① 已从入口移除。
 *
 * ## 本测试守什么
 *
 * - 入口不再做文本猜测（避免误拦回归）
 * - 工具层仍然按技能路径判定（技能级权限不能丢）
 * - 名单本身保留（用户明确要求：不是每个人都能用某些技能）
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = (p: string) => readFileSync(join(HERE, "..", "src", p), "utf8");
const CONFIG = JSON.parse(
    readFileSync(join(HERE, "..", "wechat.config.json"), "utf8"),
);

// ── ① 入口不再猜文本 ─────────────────────────────────────

test("inbound-handler 不再调用文本猜测式的技能拦截", () => {
    const src = SRC("inbound-handler.ts");
    assert.doesNotMatch(
        src,
        /maybeHandleWechatBlockedSkillIntent/,
        "入口拦技能会误伤（密码里的 api 就能劫持整条消息），应只在工具层判定",
    );
});

test("消息入口不做任何 skill 文本匹配", () => {
    const src = SRC("inbound-handler.ts");
    assert.doesNotMatch(src, /matchWechatBlockedSkillIntent/);
});

// ── ② 工具层必须保留技能级判定 ───────────────────────────

test("工具层按 blockedSkillId 拒绝（技能级权限的核心）", () => {
    const src = SRC("tool-auth-before-hook.ts");
    assert.match(
        src,
        /blockedSkillId/,
        "tool-auth-before-hook 必须保留 blockedSkillId 判断，否则技能级权限就没了",
    );
    assert.match(
        src,
        /if \(!authContext\.isMaster && !isBypassWxid && blockedSkillId\)/,
        "拒绝条件：非主人 + 不在白名单 + 命中被禁技能",
    );
    assert.match(src, /handleWechatBlockedSkillToolAuth/, "命中后要走到拒绝处理");
});

test("技能识别靠命令行里的技能路径，不是消息文本", () => {
    const src = SRC("installed-skill-auth.ts");
    assert.match(src, /resolveWechatInstalledSkillCommandMatch/);
    assert.match(src, /skillRoots/, "要用技能根目录来解析命令");
    assert.match(src, /splitWechatShellSegments/, "要拆命令段，处理 cd / && 等组合");
});

test("blockedSkills 由配置传入工具层", () => {
    const src = SRC("tool-auth-before-hook.ts");
    assert.match(
        src,
        /normalizeWechatSkillIdList\(bridgeConfig\.toolAuthBlockedSkills\)/,
        "工具层必须读取配置里的技能名单",
    );
});

// ── 配置：名单必须保留 ───────────────────────────────────

test("名单不能为空（用户要求：不是每个人都能用个别技能）", () => {
    const list: string[] = CONFIG.toolAuthBlockedSkills ?? [];
    assert.ok(
        list.length > 0,
        "toolAuthBlockedSkills 为空 = 任何人都能调用这些技能，违背技能级权限的要求",
    );
});

test("名单里的技能 id 形如目录名（能对上 skill 路径）", () => {
    for (const id of CONFIG.toolAuthBlockedSkills ?? []) {
        assert.match(
            id,
            /^[a-z0-9][a-z0-9._-]*$/i,
            `非法技能 id: ${id}（应等于 ~/.openclaw/skills/ 下的目录名）`,
        );
    }
});

// ── 误拦回归：必须真的不拦了 ─────────────────────────────

test("事故原文不再触发任何技能拦截（入口层已移除）", async () => {
    const { matchWechatBlockedSkillIntent } = await import("../src/tool-auth-policy.js");
    const text = [
        "开搞，帮我注册账号",
        "[引用 authorize的boss]: 老猪你打开这个链接…",
        "- 账号：`bajie`",
        "- 密码：`Bajie@2026a2api`",
    ].join("\n");
    const blocked = new Set(CONFIG.toolAuthBlockedSkills ?? []);
    const result = matchWechatBlockedSkillIntent(text, blocked);
    assert.equal(
        result.matched,
        false,
        `密码里的 api 不该命中任何技能，实际命中了 ${result.skillId}`,
    );
});
