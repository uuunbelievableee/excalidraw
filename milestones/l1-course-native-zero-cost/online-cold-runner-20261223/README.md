# 事件驱动冷启动验收（2026-12-23 北京时间）

保留 `6a22d8d4` 的已验收业务架构及 `ee200efc`、`ae9d9005`、`95b06f5d` 检查点。新增本地 runner 的 `--cold-start-only` 模式，只测 Vs 至终端输出。普通 Chrome 独立测试资料先由用户通过官方 SSO，然后关闭该专用窗口，由 Playwright 在同一资料上使用正常应用授权流程；不复制原个人 Chrome Profile、Cookie 或密码，不改变浏览器证书、安全设置、认证。专用资料路径 `/private/tmp/l1-cold-browser-9fo1dzr7`（仅本机私有目录），不进 Git。

## 离线和自动化接线

- Keychain 精确 scope 读取值只进入进程内存，固定表单必须 HTTPS 对应预览 origin、同源 POST 及预期路径，密码框和提交唯一后才填入。错误 origin 被离线 fixture 拒绝；正确表单登录 303、HTTP/WS 双向回显、脱敏及停机测试均通过。
- 预检提前读取原 code-server 密码，正常 SSO 后自动完成应用门禁；只接受空白专用画布。Controller 先核验 stopped/固定身份/额度、独立 watchdog ready，再启用临时 Preview；runner 一次 toolbar Vs，记录实际点击和 open，并以正常表单交互完成双层登录，终端实际回显为目标。对应环节不可自动填时调用原控制器剪贴板/系统通知，禁止盲目提交。
- 复用了原有临时联调 recipe `/private/tmp/l1-online-cold-runner-20261223/run.py`，生命周期写操作仍由 API 和唯一独立看门狗负责。recipe 在启用 Preview Ready、canonical alias 与源码核验后发出 `browser-services-ready`；`prepare-gateway-password.request` 仅按当前 run 身份将对应密码存入 Keychain，`copy-gateway-password.request` 或 `copy-code-server-password.request` 仅失败时立即复制/通知；runner 完成或失败写 `finish.request`。这些均为现有联调目录 marker，无新生命周期入口。

## 本次实际结果

- 预检确认通过，初始固定身份为 stopped，usedSeconds=4648，剩余 6152 秒。临时部署 `dpl_FghREiLqqxy4PuGoNt5RfsAmFkFf`，源 6a22d8d4。900 秒预算，最后 300 秒预留。未提前预热。
- 19:44:40.165 UTC runner 点击原生 Vs，实际浏览器 POST 开始 19:44:40.188 UTC。关联 ID `1c7e4b8c2f7a4d198e8a2cd747646481`，仅一次真实 open。服务器最终 HTTP 200，cold functionDurationMs 10904；浏览器请求未观察到 HTTP 状态，诊断 `request_failed`，随后组件挂载 refresh 在沙箱启动过程中返回 503。不是密码校验失败；无法确认浏览器传输失败的具体网络原因，不能将服务端 HTTP 200 当作浏览器成功。
- **未进入真实网关登录、code-server 登录、工作台或终端阶段**。30 秒目标未达标，无可用终端终点时刻。自动填写仅在本地模拟通过，未取得真实密码提交证据。实际 open、阶段与浏览器请求证据独立保存。没有重复点击，不再启动云端。

| 服务端阶段 | ms |
|---|---:|
| 首次 GET | 698 |
| 恢复 POST | 1647 |
| 恢复确认 GET | 595 |
| runtime cache probe | 1136 |
| editor（8080） | 4042 |
| inspect | 1044 |
| preview signing | 709 |
| apply | 1004 |
| **阶段合计** | **10875** |
| **Vercel cold 函数** | **10904** |

本次 8080 就绪最大；恢复及 GET 共 2940ms，缓存命中，未重复安装或认证健康检查。真正阻塞处于浏览器接收会话响应阶段，无法评估两层登录节省的秒数。

## 收尾与针对性离线补强

- 19:46:52.742221 UTC 独立固定身份 GET 确认 stopped，usedSeconds 4648→4774（+126），剩余 6026 秒；实验代理清理，启用部署撤销。停用 Preview `dpl_CtYySMkGidhZFTAuUYcupphN5fgZ` Ready，源码 6a22d8d4、canonical alias 已绑定，保护 `all_except_custom_domains`，Production 未变。Controller 恢复生命周期/watchdog-ready false；独立元数据确认临时 Token/runId/stopAt keys 已移除，加密 flag 值未独立读取。
- 真实失败后只对本地 runner 增加 `requestfailed` 和响应事件的竞速、固定网络原因过滤以及即时持久化；不用等待 120 秒才进入收尾。既有本地模拟刻意取消一个合成 open 请求，捕获 `net::ERR_FAILED` 并验证正常登录、WebSocket、终端、脱敏和单次合成 STOP 仍通过（offline-checks.json）。这次修改只改善取证和早收尾，未证明真实浏览器首次响应问题得到修复。未再次启动沙箱或变更业务架构。
