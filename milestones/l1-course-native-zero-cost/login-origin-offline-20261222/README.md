# 登录 POST Origin：真实 Chrome 定向复现与受限修复

基线 98111e92 / 3d156ca8，未启动云端。历史记录只能证明 POST /_local-gateway-login 返回 403 / origin_mismatch，没有保存原值，不能事后宣称历史原值已知。

## 三种 Origin 的实际区别

在同版真实 Chrome 无头模式、真实 code-server 4.146.0、原 no-referrer 和 iframe sandbox 配置下：

- iframe 自身 location/security Origin 一致，非 opaque；不是父页面 Origin。
- 浏览器实际表单请求头为 Origin: null，客户端和本地服务端的安全分类一致；该请求头不等于 iframe 自身 Origin 或父页面 Origin。
- 此结果不证明官方链路是否重写 Origin，因此增加两端分类与响应随机请求 ID，等待下一轮真实链路核对；不记录任何 Origin 值、主机名或完整能力 URL。

## 最小修复

原本地代理已通过真实验证的 handleLogin 包含“一次性 challenge + 密码”路径，允许合法 opaque 表单完成验证。新增云端全局 Origin 前置检查却在该路径前拒绝所有 null。

现在只对 **通过内部 Host 白名单的 POST /_local-gateway-login 且 Origin 字面值为 null**，允许继续进入原 handleLogin；这不是授权。必须继续通过：内容类型/大小/字段数限制、未过期一次性随机 challenge、常量时间密码校验，才能签发会话。

正常非 opaque Origin 仍需等于服务端配置的公网 Origin。父页面 Origin、未知 Origin、缺失 Origin 均不被加入白名单。其他 POST 路径及全部 WebSocket 仍拒绝 null。Host、安全 Cookie、上游固定路由及转发头清洗均保留，未更改 Referrer-Policy 或放宽 CSP。

服务端新 login_origin 事件只含分类、匹配布尔值、端口及随机请求 ID；转发头始终标为未建立信任，不用于放行。浏览器记录请求头与 iframe 自身分类，使用响应 ID 关联服务端事件。

## 定向验证

7 项 Origin 分类和原/内嵌 authority 策略用例通过。

实际部署副本 + 真实 Chrome + 真实 code-server 的本地定向回归通过（测试使用 localhost Secure-cookie 例外，不当作官方 HTTPS 已验收）：

| 请求 | 结果 |
| --- | --- |
| null，无 challenge / 无效 challenge | 403 / 403 |
| null，有效 challenge，错误密码 | 401，无授权 |
| null，有效 challenge，正确密码 | 303，随后浏览器实际到达 code-server 密码页 |
| challenge 重放 | 403 |
| 父页面 Origin / 缺失 Origin | 403 / 403 |
| 未认证编辑器资源 | 401 |
| 已持有网关 Cookie，null 的其他 POST | 403 |
| null WS / 错误 Origin WS / 匿名 WS | 403 / 403 / 401 |

没有无条件接受 null。原始分类对照及定向回归见 JSON；测试进程和临时密码配置已清理。

## 已授权真实验收准备

沿用原 /private/tmp/l1-course-probe-execution/run.command，headless=true，1200 秒总预算、300 秒停机预留。独立看门狗、8080 就绪检查与确认缺失后的单次原流程启动不变，凭证内存/管道交付不变。

下一步仅运行用户已授权的一次真实验收，核对真实客户端与代理接收分类是否一致；若仍失败，记录最早的请求/状态/Origin 分类，不猜测或添加其他白名单。若登录通过，继续 Cookie、真实授权 WS 101 与双向通信，按计划清理并 GET 确认 stopped。无论结果如何，不自动下一轮，不修改 Vercel 或方案 B。
