// 零依赖 TS 解析钩子：把 ESM 风格的 "./x.js" 说明符解析到实际存在的 "./x.ts"，
// 并把 `openclaw/plugin-sdk/*` 解析到宿主真实构建产物，使测试能真正执行依赖
// SDK 的模块（而不是只做文本断言）。
//
// 为什么需要它：插件源码按 esbuild/jiti 的习惯用 "./text.js" 引用 TS 模块，
// 而 Node 内置的 type stripping 不会做这个重映射；`openclaw` 包在开发树里
// 没有安装，只能由宿主进程注入。
//
// 不设置 format，让 Node 依扩展名自行选择 typescript-strip 转换。
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** OpenClaw core checkout that owns the real plugin SDK build. */
const HOST_DIST = process.env.OPENCLAW_HOST_DIST || "/home/rs/.local/openclaw-prefix/lib/node_modules/openclaw/dist";

export async function resolve(specifier, context, nextResolve) {
    try {
        return await nextResolve(specifier, context);
    } catch (err) {
        if (specifier === "openclaw" || specifier.startsWith("openclaw/plugin-sdk")) {
            const sub = specifier === "openclaw" ? "" : specifier.slice("openclaw/".length);
            const candidates = sub
                ? [`${HOST_DIST}/${sub}.js`, `${HOST_DIST}/${sub}/index.js`]
                : [`${HOST_DIST}/index.js`];
            for (const candidate of candidates) {
                if (existsSync(candidate)) {
                    return { url: `file://${candidate}`, shortCircuit: true };
                }
            }
        }
        if (
            (specifier.startsWith("./") || specifier.startsWith("../")) &&
            specifier.endsWith(".js")
        ) {
            const base = new URL(specifier, context.parentURL);
            const tsUrl = new URL(base.href.replace(/\.js$/, ".ts"));
            if (existsSync(fileURLToPath(tsUrl))) {
                return { url: tsUrl.href, shortCircuit: true };
            }
        }
        throw err;
    }
}
