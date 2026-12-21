# 沙箱内最小代理 + 分区 Cookie：真实 code-server 本地验证

## 结论

取得局部可行性证据：真实 code-server 4.146.0 的跨站 iframe 密码登录、分区 Cookie 和工作台双向 WebSocket 帧均已观测。没有完整验证官方 HTTPS 预览透传及全部来源边界，不作为可直接部署或完整安全验收通过的结论。按本轮范围到此停止，不启动云端实验。

## 实际环境与复用

Mac arm64，官方 code-server 4.146.0 macOS 包，下载后先核对 GitHub 官方 SHA-256，见 receipt.json；不是模拟登录服务。只创建临时 HOME、密码和新的 Chrome 上下文，不继承 Lab Token 或现有浏览器凭证。

代理使用 scripts/local-vscode-gateway.mjs 的临时副本，复用 HTTP / WS 转发、现有访问密码、登录 challenge 和来源检查。仅改本地端口和会话 Cookie 属性：网关 Cookie 及真实 code-server-session 保持原值，添加 Secure、HttpOnly、SameSite=None、Partitioned。未修改原代理、Provider、Vercel 配置或方案 B 基线。

父站 http://127.0.0.1:43000，iframe http://localhost:43001，上游真实 code-server 仅监听 127.0.0.1:43002，仍为 --auth password。两个站点不同；使用 Chrome 对 localhost Secure Cookie 的例外，没有忽略证书、禁用 Web 安全或使用现有 SSO。此环境不是公网 HTTPS，不能替代真实 TLS/官方预览兼容性验收。

## 原始结果

| 项目 | 结果 |
| --- | --- |
| 匿名网关 HTTP / WS | 401 / 401 |
| 错误 Origin 的网关登录 POST / WS | 403 / 403 |
| 真 code-server 错误密码 | POST /login 返回 200 登录错误页，显示 Incorrect password，未进入工作台 |
| 正确密码 | POST /login 302，最终页面 GET 200，iframe 出现 .monaco-workbench |
| 两层 Cookie | Secure、HttpOnly、SameSite=None、partitionKey 存在；未保存 Cookie 值 |
| 切到另一分区的顶层访问 | 401，未共享已登录分区的授权 |
| 工作台真实 WebSocket | 发送 284 帧、接收 349 帧；不记录帧内容 |
| 独立采集工作台 101 | 未捕获；CDP 握手状态列表为空，不编造 101 状态 |

result.json 保留原始 passed=false：自动判定要求同时独立采到 101，该字段未取得。不能把这一布尔值冒充全部通过；也不能忽略已实际观察到的双向帧，将其误报为连接未建立。没有继续重跑或扩大架构来补取 101。

第一次执行只到真实登录页，自动化误选 button[type=submit]；官方页面实际为 input[type=submit]。仅修正测试选择器及既有网关登录路径后执行上述定向验证，没有修改服务认证机制。最终脚本存为 verify.cjs，是本次临时执行记录，不是新的正式管理工具；其依赖包、官方二进制及原代理路径均需按记录准备，不能把归档文件当作直接部署入口。

## 限制与收尾

- 已验证真实登录与 Cookie 机制，尚未验证 OpenLabs 代理是否完整保留 Partitioned/Set-Cookie、官方 HTTPS 站点下的 Cookie 分区、网关实际 Host/Origin 绑定、链接更新和完整资源兼容性。
- 来源拒绝证据仅覆盖现有网关登录路由及 WS，不宣称所有 code-server HTTP 路由的 CSRF/来源策略均已验收。
- 本地代理端口只绑定 loopback；不能原样搬到云端或更改为任意监听、任意来源后宣称安全。原有 code-server 密码保护没有取消。
- 不宣称官方签名预览的外层认证已验证，不基于本次记录切换 auth none。
- Chrome、测试 code-server 与代理已结束，三个端口均释放；临时 HOME 与密码配置已清理。官方二进制及无密钥测试脚本保留于本地临时目录，没有加入 Git 安装包。
- 本轮未启动云端沙箱、未购买或部署资源、未新增外部服务器或域名。方案 B 及历史里程碑保持不变。
