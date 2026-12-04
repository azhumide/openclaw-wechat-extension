/**
 * 被屏蔽 skill 的意图识别：宁可漏拦，不可误拦。
 *
 * ## 真实事故（2026-11-07）
 *
 * 用户在群里引用一条「帮我注册账号」+ 面板地址 + 密码的消息，机器人**完全
 * 没回应**。排查发现是被这条规则拦掉了：
 *
 *   [WeChat ToolAuth] Short-circuit blocked skill intent
 *     skill=hengli-qunfang-api alias=api
 *
 * 原因：`hengli-qunfang-api` 被拆成单词元别名 `hengli` / `qunfang` / `api`，
 * 而密码 `Bajie@2026a2api` 里恰好含 "api"，于是完全无关的消息被整条拦下。
 *
 * 误拦的代价远大于漏拦：拦截后是**完全静默不回复**（通知全关），用户只能
 * 看到「机器人没反应」，排查要靠翻 gateway journal。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { matchWechatBlockedSkillIntent } from "../src/tool-auth-policy.js";

const BLOCKED = new Set(["hengli-qunfang-api", "doubao-image", "music", "gog"]);

function match(text: string) {
    return matchWechatBlockedSkillIntent(text, BLOCKED);
}

// ── 误拦回归 ─────────────────────────────────────────────

test("密码里的 api 不能触发 hengli-qunfang-api", () => {
    const text = [
        "开搞，帮我注册账号",
        "",
        "[引用 authorize的boss]: 老猪你打开这个链接，看下哪些可以用邮箱注册的",
        "`https://growth-city-blvd-kings.trycloudflare.com`",
        "面板登录",
        "- 账号：`bajie`",
        "- 密码：`Bajie@2026a2api`",
    ].join("\n");
    const result = match(text);
    assert.equal(result.matched, false, `不应命中，实际命中了 ${result.skillId} / ${result.alias}`);
});

test("单词元别名不再拆出来（hengli / qunfang / api 都不算）", () => {
    for (const text of ["hengli 你好", "qunfang 数据", "调用 api 接口"]) {
        assert.equal(match(text).matched, false, `不该因为含「${text}」就拦截`);
    }
});

test("doubao-image 不会因为出现 image 一词就拦截", () => {
    assert.equal(match("这张 image 怎么发不出去").matched, false);
});

test("music 是完整 skill 名，说出它就该拦（不是拆词元的误伤）", () => {
    // 注意：music 与 api 性质不同 —— api 是从 hengli-qunfang-api 里**拆**
    // 出来的词元，而 music 本身就是 skill 名。后者命中是预期行为。
    assert.equal(match("帮我放点 music").matched, true);
});

test("URL 里的字母不参与匹配", () => {
    assert.equal(match("https://example.com/api/music/list").matched, false);
});

// ── 该拦的仍要拦 ─────────────────────────────────────────

test("说出完整 skill 名要拦截", () => {
    const r = match("帮我跑一下 hengli-qunfang-api");
    assert.equal(r.matched, true);
    assert.equal(r.skillId, "hengli-qunfang-api");
});

test("紧凑写法也要拦截", () => {
    assert.equal(match("用 hengliqunfangapi 查一下").matched, true);
});

test("空格分隔写法也要拦截", () => {
    assert.equal(match("跑 hengli qunfang api").matched, true);
});

test("-skill 后缀会被归一化", () => {
    const list = new Set(["didi-ride-skill"]);
    assert.equal(matchWechatBlockedSkillIntent("调 didi-ride-skill", list).matched, true);
    assert.equal(matchWechatBlockedSkillIntent("调 didi-ride", list).matched, true);
});

test("短技能名作为独立词仍拦截", () => {
    // music 是整串别名（不是拆出来的词元），故意说 music 仍应拦截
    assert.equal(match("帮我放点 music").matched, true);
    assert.equal(match("用 gog 查邮件").matched, true);
});

// ── 边界 ─────────────────────────────────────────────────

test("空文本与空名单不匹配", () => {
    assert.equal(matchWechatBlockedSkillIntent("", BLOCKED).matched, false);
    assert.equal(matchWechatBlockedSkillIntent(undefined, BLOCKED).matched, false);
    assert.equal(matchWechatBlockedSkillIntent("hengli-qunfang-api", new Set()).matched, false);
});

test("紧贴别的字母时不命中（a2api 不算 api）", () => {
    assert.equal(match("token=xxxa2api").matched, false);
});
