Phone notify sends a push notification when an agent finishes a turn, fails, or needs a permission decision. It still sends while a Paseo client is open and focused on that agent.

The plugin uses eligible Owner phones already registered with the daemon. It reads unexpired subscriptions from `push-tokens.json` in the daemon home and posts each notification to `https://exp.host/--/api/v2/push/send`. Expo accepts the request for forwarding through the phone's push service to the Paseo app; acceptance does not confirm device delivery. The request contains the notification title, body, default sound, high priority, and routing fields: server id, workspace id, agent id, and a reason of `finished`, `error`, or `permission`.

The title normally contains the host name and agent title. The body is a preview of the assistant reply, the permission title and description, or the error message, shortened to about 220 characters. Device notification preferences, plugin muting, and hidden previews are checked immediately before submission. Hidden previews replace the agent title and body with generic text; the host name and routing fields remain. The test notification from settings sends fixed content and no session content. Push tokens are used only as the delivery address. Nothing is sent to the agent provider.

正常首次初始化或恢复默认后，插件、完成、失败和权限通知默认开启，取消和纳入子代理默认关闭。
完整有效的 ready 设置配合符合接收条件的订阅即可自动发送，无须再点一次启用；恢复默认会重新开启之前停用的通知。
安装或恢复前确认 daemon 中的接收设备，并接受上述经 Expo 外发的内容；
订阅存在不证明当前设备归属，正文截短也不等于脱敏。测试仍会发送外部请求，只是不含会话正文。

Background agents are skipped. Subagents are skipped unless Include subagents is on. Canceled turns are off by default. Different pending permission requests for the same agent can each notify. Once a request is submitted to Expo, a repeat of that pending request does not resend it, even if acceptance is unconfirmed.

权限通知独立观察公开 `pendingPermissions`，不阻塞权限 before Hook；提交前已解决或取消的请求不发送。完成预览沿准确目标回合完整分页读取，读取失败时只发状态。

仅支持个人内置 Owner：公开账号、会话和订阅来源必须可核验，其他人工账号、未知来源或偏好仍拒绝发送。不另设认证方式白名单，不要求登记新的设备密钥，兼容 Paseo 已接受的现有连接，包括免认证连接；无关 Owner 连接不阻断手机。已知凭据撤销和会话过期仍阻止发送；缺少新字段的旧订阅通过 Paseo 重新连接手机，不手改文件。这不能覆盖宿主内存中的所有实时撤权，也不能撤回已提交消息；共享多用户部署不能依赖本插件实现逐接收人授权。

Disabling Phone notify prevents automatic and test notifications. Unavailable or invalid settings
also prevent sending; reload or restore defaults in the settings screen before retrying.
The test button checks whether Expo accepts a fixed-content request. The host logs accepted ticket IDs for troubleshooting, without sending another notification. Expo receipts can confirm handoff to APNs or FCM; check the phone itself to confirm arrival. Requests time out after 10 seconds. An error or timeout does not prove that no subscription was accepted.

Paseo applies its own attention rules to native notifications. When both senders qualify, they may notify for the same event. Terminal completion and terminal input are not covered.

Requires Paseo 0.23.2 or later. The phone app must be connected to the host so a verifiable Owner subscription exists. Open Settings, then Plugins, then Phone notify. Command Center can open the same screen.
