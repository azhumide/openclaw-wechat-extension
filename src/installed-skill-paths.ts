import * as path from "node:path";

export function resolveWechatSkillIdFromPath(filePath: string, skillRoots: string[]): string | undefined {
    const normalizedFile = path.resolve(filePath);
    for (const root of skillRoots) {
        const normalizedRoot = path.resolve(root);
        const relative = path.relative(normalizedRoot, normalizedFile);
        if (relative.startsWith("..") || path.isAbsolute(relative)) {
            continue;
        }
        const segments = relative.split(path.sep).filter(Boolean);
        if (segments.length === 0) {
            continue;
        }
        // 常规布局：root/<技能目录>/...，第一段就是技能名。
        //
        // 例外（2026-11-14）：toolAuthExtraSkillRoots 里的目录本身就是「技能的
        // 家」，脚本直接平铺在根下（/home/rs/test-deploy/deploy.py）。这时第一段
        // 是文件名，拿它当技能名会得出 deploy.py 这种荒谬 id，既误导日志，也让
        // 黑名单没法按技能名（test-preview-links）拉黑它。改用目录名。
        const first = segments[0].trim().toLowerCase();
        const looksLikeFile = segments.length === 1 && path.extname(first) !== "";
        if (looksLikeFile) {
            const dirName = path.basename(normalizedRoot).trim().toLowerCase();
            if (dirName) {
                return dirName;
            }
            continue;
        }
        return first;
    }
    return undefined;
}
