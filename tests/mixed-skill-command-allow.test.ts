/**
 * 混合命令放行（方案 B，2026-11-14）。
 *
 * ## 事故
 *
 * 群聊里点歌不好使，日志里同一条消息的两条 exec 一放一拒：
 *
 *     15:13:24 ✓ python3 /home/rs/.openclaw/skills/music/music_search.py "点歌晴天"
 *     15:13:32 ✗ python3 ".../music_search.py" "点歌晴天" > /tmp/card.txt 2>&1; \
 *                python3 .../send_card.py 2>/dev/null; wc -c /tmp/card.txt
 *
 * 拒绝原文：``not eligible for the safe-readonly exec bypass because the
 * command uses shell control characters``。
 *
 * ## 根因
 *
 * ``resolveWechatInstalledSkillCommandMatch`` 逐段扫描，要求**每一段**都是
 * 技能脚本，遇到任何一段不是就 ``return { matched: false }``。上面第三条
 * 命令的第三段是 ``wc -c /tmp/card.txt``，于是整条被否决 → 落到普通 exec
 * 的只读白名单 → 被拒。
 *
 * ## 用户钦定的语义
 *
 * 黑名单留空 = 所有技能都放行；黑名单里写了技能名 = 该技能只有特定 wxid 能用。
 * 所以「没进黑名单的技能」不该因为命令里混了别的命令而整体失效。
 *
 * ## 本次改动
 *
 * 遇到非技能段改为 ``continue``（跳过）而不是 ``return { matched: false }``。
 * 只要命令里命中了一个技能，就以该技能的权限为准。
 *
 * 黑名单约束不受影响：命中黑名单技能时由 ``blockedSkillId`` 判定拦截，
 * 见 tests/skill-level-permission.test.ts。
 */

import { test } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";

import { resolveWechatInstalledSkillCommandMatch } from "../src/installed-skill-auth.js";

const CONFIG = { toolAuthAllowInstalledSkills: true } as any;
const WORKDIR = "/home/rs/.openclaw/workspace";
const MUSIC = "/home/rs/.openclaw/skills/music/music_search.py";
const SEND_CARD = "/home/rs/.openclaw/skills/music/send_card.py";

function match(command: string) {
    return resolveWechatInstalledSkillCommandMatch(command, WORKDIR, CONFIG);
}

test("点歌被拒的原命令：技能脚本 + 重定向 + 分号 + wc，整条放行", () => {
    const command =
        `python3 "${MUSIC}" "点歌晴天" > /tmp/card.txt 2>&1; ` +
        `python3 ${SEND_CARD} 2>/dev/null; ` +
        `wc -c /tmp/card.txt`;

    const result = match(command);
    assert.equal(result.matched, true, "混排了 wc 不该导致整条技能命令被否决");
    assert.equal((result as any).skillId, "music", "命中的技能应是 music");
});

test("纯技能调用仍然放行（原来的正常路径不许回归）", () => {
    const result = match(`python3 ${MUSIC} "点歌晴天"`);
    assert.equal(result.matched, true);
    assert.equal((result as any).skillId, "music");
});

test("技能脚本之间的分号串联放行", () => {
    assert.equal(match(`python3 ${MUSIC} x; python3 ${SEND_CARD}`).matched, true);
});

test("技能脚本后接只看不改的辅助命令放行", () => {
    for (const tail of ["wc -c /tmp/a.txt", "head -5 /tmp/a.txt", "cat /tmp/a.txt", "ls /tmp"]) {
        assert.equal(
            match(`python3 ${MUSIC} x; ${tail}`).matched,
            true,
            `技能脚本后接 "${tail}" 不该导致整条被拒`,
        );
    }
});

test("没有任何技能的命令不放行（仍然走普通 exec 只读白名单）", () => {
    for (const command of ["wc -c /tmp/a.txt", "ls /home", "cat /etc/passwd"]) {
        assert.equal(match(command).matched, false, `"${command}" 不含技能，不该命中技能放行`);
    }
});

test("技能出现在中间也认（不要求必须是第一段）", () => {
    const result = match(`wc -c /tmp/a.txt; python3 ${MUSIC} x`);
    assert.equal(result.matched, true);
    assert.equal((result as any).skillId, "music");
});

test("cd 到技能目录后再跑相对路径脚本仍认得出技能", () => {
    const result = match(`cd /home/rs/.openclaw/skills/music && python3 music_search.py x`);
    assert.equal(result.matched, true, "cd 到技能目录的写法应能解析出技能");
    assert.equal((result as any).skillId, "music");
});

test("空命令与纯空白不命中", () => {
    assert.equal(match("").matched, false);
    assert.equal(match("   ").matched, false);
});

test("★ 已知取舍：技能 + 危险命令混排会放行（方案 B 的代价）", () => {
    // 这是用户明选的 B 方案的固有结果，不是 bug。
    // 若日后要收紧，应改回段级判定（方案 A），并同步更新这条断言。
    const result = match(`python3 ${MUSIC} x; rm -rf /home/rs`);
    assert.equal(
        result.matched,
        true,
        "方案 B 下，只要命中未受限技能就整条放行，危险混排同样放行",
    );
});

test("黑名单约束仍在另一层：本函数只报命中，不做放行决定", () => {
    // 断言职责边界：匹配器只回答「命中了哪个技能」，
    // 「这个技能能不能用」由 blockedSkillId 判定。
    const source = readFileSync(
        new URL("../src/tool-auth-before-hook.ts", import.meta.url).pathname,
        "utf-8",
    );
    assert.match(
        source,
        /!authContext\.isMaster\s*&&\s*!isBypassWxid\s*&&\s*blockedSkillId/,
        "黑名单拒绝条件必须在钩子里仍然存在",
    );
});
