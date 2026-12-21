# 五分钟 Host 映射探测：内外 authority 不同已确认

准备检查点 1c0e5709，基于 fe0839df 的实际失败。授权上限 300 秒，其中 180 秒用于停机；本轮提前结束。只在 8092 投放带脱敏诊断的既有实验代理，原 Host 白名单、Origin 和密码检查没有变化。不向 8080 发命令，不读取密码，不调整 Vercel。

## 单次真实请求与映射结果

固定沙箱身份 GET 匹配，初始 stopped，remainingSeconds=8866。独立看门狗就绪后恢复，主流程 GET 确认 started。经官方 API 取得 8092 HTTPS 预览，只发一次有效链接 GET，HTTP 403；使用随机请求 ID 与代理日志精确关联。

| 字段 | 脱敏结果 |
| --- | --- |
| 入站 Host | 可解析，匹配已知 loopback 字面量；不匹配公网预期 Host 或其 hostname |
| 入站显式端口 | 8092，等于监听端口 |
| 公网预期 | HTTPS，有效端口 443 |
| X-Forwarded-Host | 单项，完整 authority 和 hostname 均与官方预览预期精确匹配，无显式端口 |
| X-Forwarded-Proto | https |
| X-Original-Host / Forwarded | 均缺失 |
| Origin | 本次 GET 未携带，不能据此判断表单或 WS Origin 行为 |
| 拒绝来源 | 实验代理自身 host_mismatch，校验规则未改变 |

只保存上述布尔值、数字和枚举，没有保存主机名、地址、签名 URL、Cookie、凭证或稳定主机哈希。无法从这些记录还原具体内部 Host 字符串。

## 结论

此前代码把代理收到的内部 Host 与公网预览 Host 作同一项严格比较，该假设不符合此次真实链路。需要区分内部接收 authority 与浏览器可见公网 authority，而不是简单取消 Host 校验。

单项转发头与预期匹配只证明本次观测，不建立转发头可信性；目前没有记录或验证连接对端、代理覆盖行为及伪造头的处理。不能直接信任任意 X-Forwarded-Host，也没有据此放宽任何规则。后续若获授权修复，应分别保留明确的内部 Host/端口白名单、公网 exact Origin 及可信代理边界；本轮只诊断，不实施放行修复。

未执行登录、Cookie 或 WebSocket，本次 403 不能作为这些功能失败或官方外层认证拒绝的证据。没有自动重试。

## 清理与停止

实验代理和临时文件已清理。既有看门狗执行单次 STOP，并通过固定身份 GET 确认 stopped；主执行进程随后 GET 也确认 stopped，运行目录已清理。

usedSeconds 从 1934 到 1956，本轮增加 22 秒；remainingSeconds=8844。精确停止时间见 result.json 中 independentWatchdog.finalGet.observedAt，不能将额度增加值等同于墙钟耗时。

原始脱敏结果和独立看门狗证据在 result.json；cloud-proxy.mjs 的哈希与本轮实际投放一致。方案 B、Production、Vercel 配置及原 8080 编辑器配置均保持不变。
