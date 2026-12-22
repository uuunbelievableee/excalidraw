# 冷启动自动化复验（2026-12-23，北京时间）

基线 6a22d8d4，保留已通过的线上核心功能 ee200efc 与新增文件 ae9d9005。上一轮实际 cold API 12.477 秒，其中 editor 5.406 秒、恢复及两次 GET 2.983 秒、runtime_probe 1.077 秒、8092 inspect/sign/apply 2.987 秒。此前用户两层登录及终端操作等待远超过 API 时间；完整性哈希、进程、端口、密码健康检查保留。当前无证据支持进一步删除安全校验或缩减轮询窗口。

## 最小优化与离线结果

- 普通 Chrome 原生 AX 聚焦密码框、系统剪贴板快捷键和提交动作在仅 loopback 的无敏感表单实测通过，服务返回 `Accepted`。无 SSO 绕过、无浏览器安全配置改动。测试结束已关闭临时本地服务；预检初次直接 file URL 被浏览器政策拒绝，不使用该页面，改为只提供固定合成表单的 loopback HTTP 验证。
- 原 4 个 API 定向测试文件 80/80 通过。复用已验证的 Keychain 和控制器按阶段交付当前网关及 code-server 密码，拟以正常 UI 原生粘贴与提交代替重复人工确认，终端以独立 `EDITOR_READY` 回显判定。真实运行未进入登录阶段，故本轮仅证实本地自动粘贴流程，不声称真实自动登录或性能改善已通过。未修改业务代码、架构、认证或远端资产。

## 真实单次实验结果

- 预检：应用授权成功，单元素存在，真实按钮可命中；固定 identity GET `stopped`、剩余额度 6325 秒。看门狗已就绪，900 秒预算预留 300 秒。仅临时受保护 Preview `dpl_A9vF7b2EwvcbW2Xw4KG256VR1rHT`，版本 6a22d8d4、canonical alias 已确认。
- 19:02:47.516 UTC 对已存在元素的“启动并连接编辑器”按钮发送一次点击。19:03:23.546 UTC 观察到服务暂不可用，iframeCount=0。服务端只有两条 component_mount / refresh（requestId `ca9a0002636d4b28a82710b0b8df76a9`、`8cb8a2ac316046358fe6e23b34f54662`）；分别 HTTP 503，GET 状态阶段 600ms 和 579ms，两个请求均发生在 stopped 预检状态。组件日志同样只见 http_failure 503，并无 user_open。
- 首个实际失败：已发送 UI 点击但没有观察到 open 请求（观察到 0 个真实 open）。未发恢复请求，浏览器未生成 iframe，不能将预检 refresh 503 当作真实启动请求失败。精确的 UI 点击丢失原因未核实；未重复点击。真实恢复、服务就绪、API open 响应、登录、工作台和终端回显全部无法有效测量，30 秒目标尚未通过。已有两次 12 秒级真实 open 时序仍有效。
- 若将来另行授权，优先使用课程原始 Vs 工具栏按钮（App.tsx 中直接发起 user_open 请求），先保留现有画布、用已验证的独立空白测试画布，并在点击前设置实际 open 监听，避免恢复元素的重挂载/点击竞态。本轮不再启动、不新增测试框架。

## 停机

独立看门狗于 19:03:34.542885 UTC GET 确认固定身份仍为 stopped；全程未观察到 started，也未发送 STOP（已停机）。usedSeconds 4475→4475，剩余 6325 秒，额度增量为零。临时启用 Preview 已撤销，未自动开启下一轮。

恢复：原控制器恢复 lifecycle、watchdog-ready false，移除临时 Token/runId/deadline。停用 Preview `dpl_2QYdUy9dZH8zLafrFkostAnDLN2x` Ready（commit 6a22d8d4），canonical alias 已绑定，保护 `all_except_custom_domains`，Production 未变；独立元数据确认临时 keys 不存在，未读取加密 flag 值。
