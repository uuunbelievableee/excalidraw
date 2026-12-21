# 内部代理 Host 映射最小修复

依据：1ee209d9 的单次真实映射证据。原入站为 loopback:8092，公网预览为服务端官方 API 获取的 HTTPS/443。两种 authority 不应直接相等比较。

## 规则

- 入站只允许明确的 localhost:8092、127.0.0.1:8092、[::1]:8092；没有后缀匹配或通配符。未扩大至任意 Host、任意 loopback 地址或其他端口。
- 公网 origin 必须是服务端固定沙箱预览响应核验后的规范 HTTPS 默认端口 origin，不能来自客户端头、URL 参数或表单。
- 写请求和 WebSocket 仍精确核对公网 Origin；不接受 null 或相似域名。
- 向 code-server 发送的 Host / X-Forwarded-Host / HTTPS proto 由服务端配置重建；移除所有入站 Forwarded、X-Original-Host、X-Forwarded-*，不根据它们信任来源或选择目标。
- 现有登录 challenge、两层密码、会话过期、Cookie Secure / HttpOnly / SameSite=None / Partitioned 均保留。上游固定为 127.0.0.1:8080，实验监听 8092，不启动、修改或重装原服务。

代码：internal-proxy-authority.cjs 为纯策略；internal-proxy-experiment.mjs 为复用已验证代理生成的本轮副本，既有方案 B 文件未修改。

## 定向验证

相同用例分别对策略模块与实际投放副本的内嵌策略执行：三个正常内部 authority；错误 Host、端口、大小写变体、拼接 Host；错误/缺失/opaque Origin；伪造全部转发头；非法公网配置。确认上游只使用服务端公网 authority、伪造头不进入上游。测试通过，源文件语法及 git diff --check 通过。

## 本轮真实入口（尚未执行）

现有 /private/tmp/l1-course-probe-execution/run.command 已设为 total=1200、reserve=300：固定身份/额度 GET，原独立看门狗先就绪后恢复；只读检查原 8080 登录页，官方 API 签发 8092 预览，压缩投放并校验代理源码，使用新 Chrome 上下文验证真实 HTTPS、匿名拒绝、密码登录、分区 Cookie、工作台双向帧及代理记录的 101。

凭证仅在受控进程内使用，原 code-server 密码只读获取后即清空剪贴板；不写日志或命令参数。浏览器失败时只记录阶段、状态码、固定原因及 Cookie 属性，不存值或完整能力 URL。

任一关键失败即收尾，不自动重试；按 PID 和确切源码路径清理本轮代理，然后交由看门狗单次 STOP 与 GET 确认。成功也立即收尾，不因成功自动修改 Vercel Preview。真实代理链路通过之前，不进入线上集成；本轮不修改 Vercel 或 Production。
