# 跨站 iframe 文档失败：20 分钟内本地定向核查

基线 f1cdd93a。未启动或查询 OpenLabs、未修改登录响应、Host/Origin/密码/Cookie 策略、方案 B 或 Vercel。

## 已有证据与可复现根因

历史浏览器记录只包含 document / ERR_HTTP_RESPONSE_CODE_FAILURE，没有目标类别、状态或重定向；无法事后补写历史实际状态码。

用真实 macOS Chrome、同版真实 code-server 4.146.0 及既有本地代理，复制历史 runner 的可见 Chrome 代理配置后复现：**首个本地父页面请求为 HTTP 502、无重定向，同样报 ERR_HTTP_RESPONSE_CODE_FAILURE，尚未到登录页**。不是模拟登录服务。

已安装 Playwright 在传入 bypass=127.0.0.1,localhost 后追加 <-loopback>，产生 `127.0.0.1;localhost;<-loopback>`。仅把特殊项前置为 `<-loopback>,127.0.0.1,localhost` 后，实际 Chrome 参数为 `<-loopback>;127.0.0.1;localhost`，同一本地父页面立即恢复 200。公网请求仍使用原代理，只有精确 loopback 直连，不改系统代理、不忽略 TLS 或浏览器安全检查。

这是已通过本地对照定位的 runner 文档路由缺陷；因历史缺少来源记录，不能声称已恢复了历史请求的全部细节，也不宣称真实官方 iframe 已复验。

## 登录页面状态对照

路由修复后，可见 Chrome 收到父页面 200、iframe 网关 401 HTML，两者均无重定向。DOM 确认：网关密码表单存在、可见、可编辑、已填值，表单有效且 action 同源；不是 Chrome 错误页，没有 CSP 拒绝或 JS 对话框。

临时只让显式登录 GET 返回 200 的对照，也出现同样的“点击后没有 POST，等待 code-server 登录页超时”。因此 **401 并未被证明是原因，不修改公开登录流程或资源门禁**。200 对照仅存在临时副本，最终已撤销。

可见模式的表单自动提交仍未通过；Console 只有 401 资源提示及跨源 autofocus 警告，不能把警告当作表单阻塞根因。本轮不扩展桌面控制或认证调查。

## 真实 Chrome 无头模式 + 真实 code-server 回归

恢复原 401 流程、保持修正后的代理绕过配置，无头真实 Chrome 全部定向检查通过：

- 父页面 200，网关表单 401 可加载；网关授权 POST 303，再经受保护入口 302 到 code-server 登录 GET 200。
- 错误 code-server 密码 POST 200 仍为 Incorrect password 表单；正确密码 POST 302，有限重定向后真实工作台 GET 200、.monaco-workbench 出现。
- 未授权 HTTP 和编辑器资源均 401；未授权 WebSocket 401，错误 HTTP/WS Origin 403；其他 Cookie 分区 401。
- 原有 Secure、HttpOnly、SameSite=None、Partitioned Cookie 属性保持；未读取或保存值。
- 真实工作台 WebSocket：代理日志捕获两次 101，浏览器发送 301 帧、接收 368 帧，不保存内容。主页面 CDP 握手列表仍为空，101 使用代理侧实际证据，不伪造来源。

本地使用 Chrome 的 localhost Secure-cookie 例外，并非公网 HTTPS 链路验证。无头通过不能改写为可见模式通过。

## 实际改动与恢复条件

只修改现有临时 runner 的一项代理绕过顺序；补齐后续文档事件的来源类别、状态码、MIME、脱敏重定向类别及失败阶段。完整 URL、主机能力、查询参数、Cookie 值和密码不进入报告。实际更新后的 runner 归档为 proxy_browser.cjs，仍由原控制器调用，不是新控制器或新架构。

本轮到此停止。文档路由修复具备后续有界复验依据；下一轮仍需用户单独授权。若坚持可见模式，先在云端计时前完成表单人工/自动交互预检；若采用本轮已通过的真实 Chrome 无头路径，也须明确采用该模式，不能用其结果掩盖可见模式限制。不能仅据本报告宣布官方预览全部兼容或 L1 线上交付通过。

## 证据与清理

- document-regression-before.json：原代理配置的父文档 502。
- document-regression-after.json、document-regression-console.json：修复后父页面 200、401 登录表单 DOM 与可见模式提交限制。
- document-regression-public-login.json：临时 200 登录表单对照，无改善，未保留服务改动。
- document-regression-headless.json：原响应流程的完整真实无头回归通过。
- receipt.json：测试服务端口释放、临时密码 HOME 清理及时间记录。
- document-regression.cjs：最终实际本地回归脚本；proxy_browser.cjs：修正后的原实验 runner 快照。均为工程归档，非另设实验入口。

三个本地端口均已释放，Chrome 与真实 code-server/代理均结束，临时密码配置已删除。耗时在 20 分钟范围内，没有云端请求或部署。
