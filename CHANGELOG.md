# openclaw-wechat-extension 更新日志

## [v1.4.12] - 2026-12-18

### 修复
- **群聊 message_tool 模式下重复发送收尾文本**：`reply-delivery` 把 `sourceReplyDeliveryMode` 硬编码为 `automatic`，导致群聊里 `message` 工具已经发完海报/正文后，核心又把模型收尾文本（“海报已发到群里……”“已发送到群聊”）作为 final 自动发一遍。现在按 `messages.groupChat.visibleReplies=message_tool` 显式使用 `message_tool_only`，并跳过群聊的自动 final/partial 兜底；私聊仍保持 automatic。

## [v1.4.11] - 2026-12-17

### 修复
- **requester-settle 续跑回合的最终回复发不到微信群**：`sessions_yield` 后子代理结束/失败时，核心用 `announce:requester-settle:...` 唤醒父会话。该回合没有 `trustedTurnContext` 的 `currentChannelProvider/currentMessagingTarget`，核心 `message` 工具会以 `Completion source replies require an authoritative current conversation` 拒绝；群聊 `visibleReplies=message_tool` 时又不会自动投递最终文本，于是答案只留在会话里、网页能看到，微信群里收不到。现在插件在群聊 `message_tool` 模式下检测 requester-settle 回合：若本轮没有成功发过 `message` 工具，就用插件 outbound 直接补发最终文本；已成功发送的回合不重复。

## [v1.4.10] - 2026-12-13

### 修复
- **durable ingress 事件未 adopt，导致同一任务被 5 分钟一次重试**：`bridge-runtime` 收到 `lifecycle` 后没有继续传给 `handleInboundMessage`，`dispatchChannelInboundTurn` 也没拿到 `turnAdoptionLifecycle`，事件永远停在 `claim→adoption`；300 秒后判 `handler-timeout`，spooled update 保留重试，同一个群任务被反复执行。现在把 lifecycle 从 ingress dispatch 一路传到核心的 `turnAdoptionLifecycle`，turn 接纳后由核心 `onAdopted` tombstone，重试链才会结束。

## [v1.4.9] - 2026-12-10

### 修复
- **tool-auth 记录改用稳定 peer**：`handleInboundMessage` 仍把 `body.from`（桥接别名）传给 `enqueueWechatInboundToolAuth`，核心 message tool 从 auth 记录里取到 `azhumideo` 并生成 `user:azhumideo` 的合成会话。现在写 `sessionChatKey`（私聊 wxid / 群聊 chatroom），入口别名不再进入 auth 记录。

## [v1.4.8] - 2026-12-10

### 修复
- **入口 `from` 也统一为稳定 peer**：此前只改了 ctx，`WechatInboundContext.from` 仍返回桥接别名，后续 `enqueueWechatInboundToolAuth`、route record、头像解析都还能拿到 `azhumideo`。现在 direct 的 `from` 返回 `resolvedSenderId`（wxid），群聊仍为 chatroom id；`conversationLabel` 保留人类可读昵称。

## [v1.4.7] - 2026-12-10

### 修复
- **补 dispatch_action 的嵌套 message 归一化**：模型现在通过 `dispatch_action` 调 `message`，核心在外层派发时就会按当前聊天目标解析会话；只在嵌套 `message` 上改 target 已经晚了一步。现在 before-tool hook 也拦截 `dispatch_action(id=message)`，把 `args.target` 归一为 wxid。另补 `currentChannelId` / `currentMessagingTarget` 等显式上下文，避免核心从展示名反推目标。

## [v1.4.6] - 2026-12-10

### 修复
- **lastRoute 写入稳定 peer**：`dispatchChannelInboundTurn` 的 `record.updateLastRoute.to` 仍使用 `from` 别名（如 `azhumideo`），核心据此为别名建立/复用 direct 会话，导致前两版修完 target 和 ctx 后窗口仍重复。现在私聊写 `sessionChatKey`（wxid），群聊写 chatroom id。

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
