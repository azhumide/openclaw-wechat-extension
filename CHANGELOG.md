# openclaw-wechat-extension 更新日志

## [v1.4.5] - 2026-12-10

### 修复
- **私聊 ctx 的 `from` / `OriginatingTo` 改用 wxid**：上一版只修了 message tool 的 `target`，但核心从 `ctx.from` 记录出站消息归属；`from` 仍是桥接别名（如 `azhumideo`），每次 message tool 调用仍会新建 `direct:azhumideo` 会话。现在 direct 会话的 ctx 投递 peer 统一为 `resolvedSenderId`（wxid），群聊仍用 chatroom id；`conversationLabel` 仍保留人类可读昵称。新增 3 条回归测试。

## [v1.4.4] - 2026-12-10

### 修复
- **私聊 message tool 目标统一到 wxid**：模型调用 `message` 未给 `target` 时，旧逻辑回落到 `ctx.from`（桥接投递别名，如 `azhumideo`），核心会为这个别名新建一个会话，导致同一微信号出现 `direct:azhumideo` 与 `direct:wxid_...` 两个窗口。现在 direct 会话优先使用 `senderId` / `ctx.senderId` / session key 里的 wxid；显式传入昵称别名也会重写为 wxid。群聊行为不变。新增 5 条回归测试。

## [v1.4.3] - 2026-12-09

### 修复
- **manifest schema 与源码同步**：`openclaw.plugin.json` 的 `configSchema` / `channelConfigs.wechat.schema` 改为构建时从 `src/channel-config-schema.ts` 生成，补回此前遗漏的 20 个配置键（`bridgeMediaToken`、全部 `toolAuth*`、`ownerExecBypassApproval` 等），并把 `accounts` 纳入 TS schema。新增双向全量一致性测试，防止再次漂移。
- **message tool 媒体参数声明**：`describeMessageTool` 现在声明 `filePath` / `mediaUrl` / `mediaUrls` / `path` / `fileUrl` 插件私有参数与 `mediaSourceParams.send`，与提示词和 subagent 发送路径对齐（OpenClaw 2026.12.x 将渠道私有参数移出核心 schema）。
- **桥接归属收紧**：删除 `supervised-service` / `default-on` 两个 `shouldStart: true` 兜底；没有明确 gateway/node 角色的进程默认不启动桥接，避免 doctor、一次性 CLI 等第三个进程抢单例锁。新增对应测试。

## [v1.4.2] - 2026-12-04

### 修复
- **channel start 主动探活桥接 socket**：OpenClaw 2026.12.2 的插件启动顺序下，register 阶段建立的 bridge WS 会在 runtime-attach 后被孤立并静默断开，close 事件不触发，插件的重连看门狗把它当成仍然在线。`startAccount` 现在会发 ping 探活，2.5 秒无 pong 就 terminate 并重建连接，保证 socket 属于存活的插件运行时。
- **heartbeat 超时改为强制回收**：超过 70 秒无 pong 时不再只调用 `close()`（对已死 socket 不生效），而是 terminate、清空 active socket、释放单例锁并重新调度连接。

## [v1.4.1] - 2026-07-02

### 修复
- **移除废弃钩子**：删除了 `subagent_spawning` 生命周期钩子注册，改用 `subagent_spawned`。消除 OpenClaw 2026.6.11 启动时打印的 deprecation warning（`typed hook "subagent_spawning" is deprecated`），提升启动日志整洁度。此钩子已在 Core 层面被替代，移除不影响任何功能。

# openclaw-wechat-extension 更新日志

## [v1.2.0] - 2026-05-06

### 变更
- **项目清理**：引入 `.gitignore`，移除 `node_modules` 缓存对版本库的污染。
- **构建脚本**：在 `package.json` 中新增 `build` 脚本，支持使用 `esbuild` 进行 ESM 格式构建。
- **内部依赖重构**：更新了 `plugin-sdk-core` 和 `plugin-sdk-channel-actions` 的内部引用路径（从 `Rq2JD8YM` 等旧指纹迁移至 `6xoeEgQi` 等新指纹），确保与最新的 OpenClaw SDK 环境兼容。
- **配置规范化**：移除了 `package.json` 中冗余的 `repository` 和 `keywords` 字段，使配置更符合 Extension 标准。
