# 沙箱内代理真实 HTTPS 实验：首个 Host 校验失败后停止

基线 9700f057。授权预算 1800 秒，预留 300 秒停机；实际提前结束。复用固定身份控制器、独立看门狗及本地验证过的代理副本，实验端口 8092，原 8080 继续使用 password 模式。

## 实际结果

- 固定身份匹配，初始 GET stopped，remainingSeconds=8927。
- 看门狗就绪后恢复，主流程 GET 确认 started。实验开始记录为 2026-12-21T18:55:48.890516Z。
- 原编辑器就绪检查：进程匹配、8080 监听、登录 HTTP 200、认证后编辑器 HTTP 200、安装复用、密码配置未改变。此为沙箱内部检查，不代替官方 HTTPS iframe 验收。
- 官方接口为 8092 签发 HTTPS 预览；原始能力链接只在进程内使用，没有写入本报告、日志或 Git。
- 浏览器首个匿名 HTTPS 请求返回 403。代理两端证据关联：实验代理日志明确记为 rejected / host_mismatch，预期网关未授权响应 401 未取得。
- 未进入 iframe 登录、分区 Cookie、工作台或 WebSocket，未取得真实编辑器 101；因此没有接入 Vercel Preview 或开展线上功能验收。
- 实验代理进程及相关临时文件清理成功。未改变原 code-server 密码、8080 配置、Vercel 环境变量、Production、方案 B 或历史里程碑。
- 独立看门狗单次 STOP 后 GET 确认 stopped；主流程最终 GET 同样确认 stopped。usedSeconds 从 1873 到 1934，增加 61 秒；remainingSeconds=8866。准确 GET 时间见 result.json。

## 精确结论与限制

首个实际失败是代理自身严格 Host 校验，与“以官方预览 URL 的 host 作为代理入站 Host”的适配假设不一致。没有保留实际入站 Host 值，不能猜测是哪一层改写、改写成什么值；不把此 403 当作官方预览外层认证拒绝、密码错误或分区 Cookie 不兼容的证据。

原始 execution.failedAt 为后续提取日志阶段；真正第一个失败点以 proxyBrowser.firstFailurePhase=anonymous_https_request 及代理 host_mismatch 为准。

本轮到此停止，不取消 Host 限制，不自动重试，不修改架构。若用户另行安排修复，最小缺口仅为安全记录并核对官方预览的入站 authority、可信转发头及 exact Origin 映射，不能直接信任任意 Host / X-Forwarded-Host 或使用通配符。本轮不实施该修复。

## 证据

result.json 包含脱敏执行结果、原编辑器就绪凭据、浏览器结果与独立看门狗确认。cloud-proxy.mjs 是 SHA-256 与实际投放一致的实验副本，proxy_browser.cjs 是实际验证脚本；两者不包含配置中的密码、Token 或签名 URL。文件是实验归档，不是正式部署入口。
