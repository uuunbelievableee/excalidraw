# 单次白板授权离线验收

基线 `a3430b58`，独立分支 `codex/l1-once-authorized-editor`。历史里程碑及部署未变。

## 实现与安全边界

- 显式服务端配置 `OPENLABS_PROXY_ENTRY_MODE=ticket`，默认仍为 `password`。现有应用门禁、固定沙箱身份、生命周期、截止时间、独立看门狗和密码配置继续使用。
- open/refresh 返回与授权 Cookie、运行身份、预览租约绑定的同源导航标识。iframe GET 必须再次通过应用授权及浏览器导航检查。刷新同一有效租约返回稳定标识，完整页面重载重新签票。
- 30 秒以内的随机一次性票据由后端签发，保存在私有目录中的仅为票据哈希和绑定信息。消费时原子重命名并删除，校验固定沙箱、运行、父页面、公网来源及到期时间。原 code-server 密码由受控网关在沙箱内正常提交，校验编辑器响应，并签发 HttpOnly、Secure、SameSite=None、Partitioned Cookie。
- 浏览器脚本可见的是无独立授权能力的同源导航标识。服务端 303 导航携带短时票据，票据未进入应用 JSON、持久化场景或应用日志；浏览器网络工具及外层 HTTP 基础设施仍可能观察导航 URL。票据签发绑定白板会话、兑现绑定运行和沙箱等上下文；跨源兑换本身仍具有短时 bearer 特性，不能声称具有浏览器持有证明。真实 OpenLabs 对附加业务查询参数的转发及日志边界尚待核验。Lab Token 和原密码不交付浏览器脚本。

## 离线结果

- Vitest 7 个文件 99/99（API、Provider、旧组件及票据组件）。
- Python runtime 10/10。
- 原密码代理 test-service.cjs 通过（HTTP、WS、Host/Origin、Cookie、租约、到期及脱敏）。
- 本地真实 code-server 4.146.0 + 隔离 Chrome HTTPS 21/21，使用仅测试环境的证书公钥 pin。匿名 HTTP/WS、错误 Host/Origin、无效/过期/错误运行/沙箱/父页面票据、顶层导航拒绝均通过；并行兑换只有一个成功；真实工作台加载、两个安全分区 Cookie、重放拒绝、刷新重连、脚本直接兑换拒绝及日志脱敏通过。代理证实 101，浏览器实际发送 21 帧、收到 11 帧（浏览器 CDP 未独立捕获 OOPIF 的 101）。
- API 定向 TypeScript 检查通过。

运行测试：`yarn vitest run api/vscode excalidraw-app/components/VscodeEmbed.test.tsx excalidraw-app/components/VscodeEmbed.ticket.test.tsx`，`python3 scripts/openlabs-internal-proxy/test_runtime.py`，`node scripts/openlabs-internal-proxy/test-service.cjs`，`node scripts/openlabs-internal-proxy/test-ticket-browser.cjs <现有本地code-server可执行文件>`。

## 下一轮

取得独立真实部署及运行预算授权后，先部署受保护的停用 Preview，核对应用授权、固定沙箱及额度，准备既有看门狗并确认就绪，再临时启用票据模式及生命周期。一次点击 Vs，从点击直到完整工作台可操作连续计时（含授权票据和密码登录，不提前恢复沙箱）；验证官方 HTTPS 导航、未授权拒绝、真实 WS 及刷新。首次代理文件升级可能增加耗时，单独记录，不从总耗时扣除。失败或达到收尾时间即按既有流程清理代理、GET 确认 stopped，关闭生命周期、撤销临时配置及旧的启用部署。回滚使用默认 password 模式，生产及历史方案 B 保留。此次无真实 OpenLabs 请求、Vercel 部署或新增费用。
