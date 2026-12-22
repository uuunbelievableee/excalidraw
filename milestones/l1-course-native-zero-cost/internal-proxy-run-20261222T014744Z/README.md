# 25 分钟代理验收：原编辑器启动成功，跨站文档加载失败后停机

基线 dc218971，启动保护检查点 7a0df795。授权总预算 1500 秒，预留 300 秒，实际提前收尾。

## 真实执行结果

1. 固定身份 GET 匹配，初始 stopped，usedSeconds=0、remainingSeconds=10800。本轮额度与前轮不同，以实际 GET 为准。
2. 旧标记为 ready，但进程身份不成立且 8080 未监听。完整 /proc 检查没有匹配原安装的进程，确认缺失后，仅调用一次现有启动流程。
3. 原编辑器启动成功：进程验证、8080 监听、登录 HTTP 200、认证后编辑器 HTTP 200，复用安装，密码配置未改。具体 attemptId 及 absenceEvidence 见 result.json。
4. 8092 代理源码 SHA-256 与仓库脚本匹配，使用官方 HTTPS 预览进行实际请求。匿名 HTTP 401、匿名 WebSocket 401、错误 WebSocket Origin 403；没有再记录 host_mismatch。
5. 首个失败在 cross_site_gateway_login 阶段：浏览器 document 请求报 net::ERR_HTTP_RESPONSE_CODE_FAILURE。未取得登录 POST、Set-Cookie、浏览器会话 Cookie、工作台或授权后 WebSocket 101/双向帧证据。
6. 首个失败后清理实验代理和临时文件，独立看门狗单次 STOP，并 GET 确认 stopped；主流程最后 GET 也为 stopped。usedSeconds=95、remainingSeconds=10705；额度增加 95 秒，不能当作完整墙钟耗时。准确停止时间见独立看门狗 finalGet。

## 可得结论与证据限制

原编辑器“只在确认缺失后启动一次”的流程真实通过。代理修复后的请求取得了预期的拒绝状态，未再见原 Host 拒绝，但不能把这些状态等同于完整编辑器可用。

浏览器失败目标的来源类别和 HTTP 状态未被保留，因此无法确定故障是在本地父页面、官方 iframe 还是具体代理层。不能凭文档加载错误判断密码、Cookie、CSP 或官方预览认证失败，也不根据旧浏览器记录作结论。

原执行报告 failedAt 位于后续收集日志步骤，首个浏览器失败应以 proxyBrowser.firstFailurePhase 和 document 错误码为准。

本轮未建立真实代理链路成功里程碑，不自动重试。仅记录下一次如获授权所需的最小证据缺口：将浏览器失败文档区分为本地父页面/配置的官方预览来源/其他来源，并关联实际 HTTP 状态，仍不得保存完整能力 URL 或凭证；本轮不实施新修改。

## 配置与收尾

原 8080 仅进行了用户明确授权的单次既有启动，没有重装、密码更改或配置轮换。Vercel Preview、Production、方案 B 及历史里程碑未变。

网关密码曾按阶段安全复制并发送系统通知，code-server 登录阶段未到达；未提前覆盖为另一密码。执行记录只保存密码类型，未保存密码值。清理临时剪贴板逻辑及内存清空由现有入口完成，没有读取或保存既有浏览器凭证。

result.json 包含脱敏主执行及独立看门狗证据。实际代理源文件为 scripts/deployment-feasibility/internal-proxy-experiment.mjs（哈希校验见 JSON），不重复复制既有代码或创建新控制器。
