/**
 * 额外信任的技能根目录（方案 B，2026-11-14）。
 *
 * ## 事故
 *
 * 群里让机器人「部署一个测试链接」，模型按 test-preview-links 的 SKILL.md
 * 执行：
 *
 *     cd /home/rs/test-deploy && python3 deploy.py online ti-hu-qi-che --ttl 1800
 *
 * 被拒：
 *
 *     not eligible for the safe-readonly exec bypass because the command uses
 *     shell control characters ... it did not match a trusted installed-skill command
 *
 * ## 根因
 *
 * 信任的技能根目录是从 workspaceBase 推导出来的（~/.openclaw/skills、
 * ~/.agents/skills 等）。而 test-preview-links 是个纯文档技能，目录里只有
 * SKILL.md 和 references/，真正的脚本在 /home/rs/test-deploy/deploy.py。
 *
 * 于是命令里没有任何 skills/ 路径 → 匹配器 matched=false → 落进普通 exec
 * 只读白名单 → cd 和 python3 脚本都不在白名单 → 拒绝。
 *
 * 对比 music 技能：脚本就在 ~/.openclaw/skills/music/ 里，所以能放行。
 * 差别不在技能有没有权限，而在脚本放哪儿。
 *
 * ## 修法
 *
 * 新增配置 toolAuthExtraSkillRoots，把这类目录声明为信任根。
 *
 * ## 顺带修的坑
 *
 * skillId 原本取相对路径的第一段。额外根目录下脚本是平铺的
 * （/home/rs/test-deploy/deploy.py），第一段是 "deploy.py"，于是 skillId
 * 变成 "deploy.py" —— 日志误导，且黑名单没法按技能名拉黑。改为取目录名。
 */

import { test } from "node:test";
import assert from "node:assert";

import { resolveWechatSkillIdFromPath } from "../src/installed-skill-paths.js";
import { resolveWechatInstalledSkillCommandMatch } from "../src/installed-skill-auth.js";

const EXTRA_ROOT = "/home/rs/test-deploy";
const CONFIG = {
    toolAuthAllowInstalledSkills: true,
    toolAuthExtraSkillRoots: [EXTRA_ROOT],
    toolAuthBlockedSkills: [],
} as any;
const WORKDIR = "/home/rs/.openclaw/workspace";

function match(command: string, cfg: any = CONFIG) {
    return resolveWechatInstalledSkillCommandMatch(command, WORKDIR, cfg);
}

// ── skillId 解析 ─────────────────────────────────────────


test("额外根目录下平铺脚本：skillId 取目录名，不取文件名", () => {
    assert.equal(
        resolveWechatSkillIdFromPath(`${EXTRA_ROOT}/deploy.py`, [EXTRA_ROOT]),
        "test-deploy",
        "平铺脚本不该把 deploy.py 当成技能名",
    );
});

test("常规技能布局不受影响：skillId 仍是技能目录名", () => {
    const roots = ["/home/rs/.openclaw/skills"];
    assert.equal(
        resolveWechatSkillIdFromPath("/home/rs/.openclaw/skills/music/music_search.py", roots),
        "music",
    );
    assert.equal(
        resolveWechatSkillIdFromPath("/home/rs/.openclaw/skills/kdocs/scripts/run.sh", roots),
        "kdocs",
    );
});

test("额外根目录下的子目录脚本仍取子目录名", () => {
    assert.equal(
        resolveWechatSkillIdFromPath(`${EXTRA_ROOT}/tools/backup.py`, [EXTRA_ROOT]),
        "tools",
        "有多段路径时第一段是子目录，不是文件名",
    );
});

test("根目录之外的文件不返回 skillId", () => {
    assert.equal(resolveWechatSkillIdFromPath("/tmp/evil.py", [EXTRA_ROOT]), undefined);
    assert.equal(resolveWechatSkillIdFromPath("/home/rs/other/x.py", [EXTRA_ROOT]), undefined);
});

// ── 放行判定 ─────────────────────────────────────────────


test("test-preview-links 的真实命令被放行（事故原命令）", () => {
    const result = match(
        "cd /home/rs/test-deploy && python3 deploy.py online ti-hu-qi-che --ttl 1800",
    );
    assert.equal(result.matched, true, "额外根目录下的 deploy.py 应被信任");
    assert.equal((result as any).skillId, "test-deploy");
});

test("deploy.py 的 health / list / online / offline 都放行", () => {
    for (const sub of ["health", "list", "url foo", "online foo --ttl 60", "offline foo"]) {
        const result = match(`python3 ${EXTRA_ROOT}/deploy.py ${sub}`);
        assert.equal(result.matched, true, `deploy.py ${sub} 应放行`);
    }
});

test("没配置额外根目录时，deploy.py 命令不被信任（证明配置才是开关）", () => {
    const noExtra = { ...CONFIG, toolAuthExtraSkillRoots: [] };
    const result = match(`cd /home/rs/test-deploy && python3 deploy.py list`, noExtra);
    assert.equal(result.matched, false, "不声明根目录就不该放行");
});

test("music 技能不受影响（回归守卫）", () => {
    const result = match(
        `python3 /home/rs/.openclaw/skills/music/music_search.py "点歌晴天"`,
    );
    assert.equal(result.matched, true);
    assert.equal((result as any).skillId, "music");
});

test("完全不相关的命令仍然不放行（边界守卫）", () => {
    for (const command of ["ls -la /tmp", "cat /etc/passwd", "ss -lntp | grep 8899"]) {
        assert.equal(match(command).matched, false, `"${command}" 不含技能，不该放行`);
    }
});

// ── 黑名单可拉黑（skillId 修正的收益）────────────────────


test("额外根目录的技能可以按目录名拉黑", () => {
    const blocked = { ...CONFIG, toolAuthBlockedSkills: ["test-deploy"] };
    const result = match(`python3 ${EXTRA_ROOT}/deploy.py list`, blocked);
    // 匹配器只负责报命中；拦不拦由 blockedSkillId 判定，这里确认 id 能被对上
    assert.equal((result as any).skillId, "test-deploy");
    assert.ok(
        blocked.toolAuthBlockedSkills.includes((result as any).skillId),
        "skillId 必须等于目录名，黑名单才拦得住",
    );
});
