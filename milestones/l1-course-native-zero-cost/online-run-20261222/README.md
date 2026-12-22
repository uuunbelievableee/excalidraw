# Vercel 内部代理首次线上验收：登录后卡住，已安全收尾

部署源码 1783da70，固定沙箱 2026-12-14T18:35:59.828644+00:00。授权 1800 秒、停机 reserve=300；仅使用现有课程分支及原独立看门狗。

## 实际证据与来源

- 服务端：单次 user_open / open 最终 HTTP 200，请求 ID 747ecb6b8687453d81334f483358a724。Provider、8080 就绪及 8092 租约最终成功；不能以此代替编辑器或 Python 通过。
- 浏览器自动观察：白板生成 1 个 vscode-preview-iframe，15:16:08.546Z 可见 Gateway password 登录表单。
- 人工：用户回复“网关已通过”，随后反馈“卡在这里了”。这两条均保留为人工来源；不把点击提交等同于认证跳转或工作台成功。
- 浏览器后续自动观察：iframe 停留在网关登录提交路径，未取得 code-server 登录表单或工作台证据；跨 iframe 读取超时。首个产品阻塞为提交第一层登录后的停滞，具体 HTTP 状态和 Cookie 接收原因未采集到，根因未知。
- 服务端代理：3 条脱敏 login_origin，实际 Origin 分类为 opaque/null；没有归档 ws_upgrade 101。不据此推断密码正确、nonce 有效或认证完成；不推测为 Origin 被拒绝。
- 先前 component_mount / refresh 的 503 发生在停机阶段，是 refresh 不启动沙箱的预期拒绝；不能拿它代替真实 open 的结果。
- 鼠标/键盘操作与 Chrome 人工窗口操作存在冲突、浏览器工具出现超时；中途发出的激活提醒在发现 started 后已主动撤回，随后明确通知不要再点击。未程序化重放 open。

## 耗时与未通过项

- 平台会话函数日志有一次 HTTP 200、cold invocation 的 functionDurationMs=45836；这是函数调用耗时，不是已可操作的终端耗时，也不是已经拆解的沙箱/资源/人工登录各阶段耗时。
- 30 秒“点击到终端回显”未通过；完整工作台与终端未确认，人工登录阶段没有有效的独立计时。
- WebSocket 101/双向通信、hello.py、Ctrl+C、拖动缩放、刷新恢复和文件持久化均未在本轮线上完成。不建立线上完整功能成功里程碑。

## 收尾

15:25:19Z 请求提前收尾，15:25:34.387619Z 独立看门狗已单次 STOP + 固定身份 GET 确认 stopped；usedSeconds 492 -> 1305，消耗增加 813 秒，remainingSeconds=9495。早于原停机阶段截止，没有自动延期。

本轮启用部署 dpl_9UAsT1y6Q9cP6rjyUqtjmqoHMktt 已撤销；归属校验后终止 8092 代理并删除其运行配置/临时密码。原 8080 安装、密码与方案 B 未改。

生命周期及 watchdog-ready 已恢复 false；本轮 OPENLABS_TOKEN / RUN_ID / RUN_STOP_AT 已移除。停用 Preview dpl_6kgWAaLQ3sJ67pA648BLENH3PjUZ Ready。Production 保持不变。公开记录不包含 Token、密码、Cookie 值或完整签名链接；原始 Vercel 日志不进入 Git。

不自动开启下一轮。当前转为用户授权的本机 Keychain 凭证流程改进，不再消耗沙箱运行时间。
