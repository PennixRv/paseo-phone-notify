# Phone notify

Paseo plugin that pushes finished turns, failures, and permission requests to phones already registered with the daemon.

The listing page is `OVERVIEW.md`. This plugin reads `push-tokens.json` on the daemon at runtime. Do not commit that file, daemon config, or push tokens.

## 安装前确认默认推送范围

正常首次初始化及“Restore defaults”采用启用默认值：插件、完成、失败和权限请求通知为开，
取消通知和纳入子代理为关。形成完整有效的 `ready` 设置且已有符合下述接收条件的未过期订阅时，就可自动发送，
不另等一次启用操作；恢复默认会重新启用之前关闭的通知。订阅存在只是接收前提，不证明每台
手机当前仍属于预期接收人。安装或恢复默认前，确认这些接收设备及下述外发内容；要停用，
在Plugins > Phone notify关闭Enabled，自动和测试通知都会停止。

通知经 Expo 转交手机推送服务。默认标题包含主机名和 Agent 标题，正文可能含约 220 字符的回复预览、权限标题／描述或错误消息，并带路由标识。手机的通知停用、插件静音和隐藏预览偏好在每次提交前读取；隐藏预览会移除 Agent 标题和正文预览，仍保留主机名和点击所需路由。截短及移除 Markdown 不等于脱敏，默认仍会发送预览。固定正文测试也是外部推送请求，只是不含会话正文。

## 仅用于个人 Owner 部署

最低宿主为 Paseo 0.23.2。每次发送通过公开 API 核对个人内置 Owner 及接收设备会话，不另设认证方式白名单，不要求登记新的设备密钥；兼容 Paseo 原生接受的现有连接，包括免认证连接。其他人工账号或无法核验的订阅来源仍不在个人部署支持范围；测试按钮只允许内置 Owner 调用。无关 Owner 连接不阻断手机，不要求为此修改 Paseo 的全局认证配置。

订阅必须带有可核验的 Owner 来源、有效租期和完整通知偏好。已知凭据撤销、会话过期或设备偏好拒绝时不发送。旧订阅缺少这些字段时，通过 Paseo 重新连接手机，不手改 `push-tokens.json`。读取失败、坏 JSON 或未知结构显示失败，不能解释成“没有设备”。

这些检查不能证明宿主内存中所有实时撤权状态，也不能撤回已提交到 Expo 的消息。当前支持范围是接受这一残余风险的个人 Owner；共享多用户或外部认证部署不可依赖本插件实现逐接收人授权。

## 权限通知不阻塞权限界面

权限通知来自公开 Agent 订阅的 `pendingPermissions`，不注册权限 before／after Hook，也不等待 Expo 才让工具请求进入待答状态。提交前再次核对准确请求仍在待答；请求已解决、取消、观察失效或插件已停用时，取消尚未提交的通知。观察出错后等待新的完整可信快照；日志要求重新加载时，先恢复插件观察，不靠重发推测状态。

不同待答请求分别通知。同一请求一旦提交，即使网络结果未知也不自动重发。完成通知保留准确 turnId，并沿公开时间线分页读取完整目标回合；读取失败时只发状态正文，不拿不完整预览充当最终回复。Android 推送使用 `priority: "high"`，这不保证网络或设备必达。

## Choose the release source

The [public Paseo listing](https://paseo.sh/plugins/opennavo/phone-notify) is the upstream
`opennavo/phone-notify` artifact. Its reviewed commit
`316cf990ace20bd5f87b67835e67b0a163a8eba7` contains version `0.1.0`. Installing from that
listing does not install the Pennix-managed fork, even though both use the runtime ID `phone-notify`.

For a managed deployment, use Git origin `https://github.com/PennixRv/paseo-phone-notify.git`
and the full commit approved for that host. For example, the
[v0.1.3 release](https://github.com/PennixRv/paseo-phone-notify/releases/tag/v0.1.3) pins to:

```bash
paseo plugin install git:PennixRv/paseo-phone-notify --ref fa6affa9dce3d9e3cd5078bafdf3ca8980442393
```

Use this command on a fresh target only. For an existing managed deployment, use its owner’s
approved upgrade or rollback path. Check the source and resolved commit in `paseo plugin ls phone-notify`;
the runtime ID and `running` status alone do not identify the release.

## Develop and check

受管 Git 安装由 `paseo-plugin.json` 的 `build` 步骤执行锁定的 `npm ci`，明确安装开发依赖并禁用生命周期脚本。官方编译器还需解析公开 SDK 的类型依赖，因此不能只安装生产依赖，也不能用已有 `node_modules` 的源码目录代替干净取得的发行源码验收。

Development checks (Node.js 24.7 or later; uses the built-in test runner and TypeScript support):

```bash
npm install
npm run typecheck
npm test
```

Tests run the actual notify/push modules with synthetic settings, temporary subscription files,
and intercepted HTTP requests. They never read the production daemon home or send to a real device.

Only complete, valid `ready` settings permit notifications. Normal first-run defaults come from
Paseo's settings initialization; invalid, incomplete, non-ready, or unreadable settings do not
enable notifications. Reload or restore settings in Plugins > Phone notify to recover.
Disabling Phone notify also blocks the test notification on the server.

## Diagnose a missed or duplicate push

1. **Expo acceptance.** On an approved test host, verify the loaded commit, then send one
   fixed-content notification from **Settings → Plugins → Phone notify** and note the time.
   `accepted` means Expo returned a valid ticket for every subscription. HTTP success alone or an
   unreadable ticket is not acceptance. `failed` can include partial acceptance or an unknown outcome.
   Check `paseo plugin logs phone-notify` for the corresponding `test` entry and its `expoTickets`
   array. Automatic sends also log the agent and the available turn or permission request ID.
2. **Handoff to APNs or FCM.** About 15 minutes after sending, within Expo’s 24-hour retention
   window, query the accepted ticket IDs with the [Expo receipt endpoint](https://docs.expo.dev/push-notifications/sending-notifications/#push-receipts).
   Substitute the IDs from the same log entry, never push tokens:

   ```bash
   curl --silent --show-error --fail-with-body \
     --json '{"ids":["TICKET_ID_FROM_EXPO_TICKETS"]}' \
     https://exp.host/--/api/v2/push/getReceipts
   ```

   Receipt `ok` confirms provider handoff only. An absent receipt leaves handoff unknown;
   `error` gives the provider failure. For `DeviceNotRegistered`, stop testing that subscription
   until the phone reconnects and re-registers through Paseo. Paseo owns the subscriptions file;
   the plugin does not edit it. Keep ticket IDs in host diagnostics and out of shared reports.
   分享排障结果前，还应遮蔽主机名、服务器／工作区／Agent／回合／请求标识、标题及预览；
   只保留必要时间、状态和交付阶段，不附原始日志、订阅文件或未经处理的手机截图。
3. **Device receipt.** On the intended phone, check the system notification list, note whether
   the app was foregrounded or backgrounded, and record the arrival time and display behavior.
   For a controlled turn or permission event, also open the notification and verify the target
   agent. Neither a ticket nor a receipt can verify these observations.

Paseo’s [native attention policy](https://github.com/getpaseo/paseo/blob/c09a3d81e772a747dd11bca43d860f3518f07c2d/packages/server/src/server/agent-attention-policy.ts)
can suppress push when an eligible client is active; Phone notify sends independently of that
presence check. To investigate duplicates, compare distinct controlled events with the agent
focused and with no eligible active client. Match the native event, plugin log, and phone
observations for the same event before changing either sender. Do not resend because a ticket,
receipt, or banner is missing.
