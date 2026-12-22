# 线上冷启动调用链离线核查（2026-12-23）

线上核心功能安全基线 `milestone/l1-online-core-functional-20261223` / `ee200efc`，实际部署源码 `1783da70`。本轮只进行离线代码检查、最小修改和模拟回归，未启动沙箱或部署。

## 45.836 秒历史证据

`online-run-20261222/invocation-timing.jsonl` 留存 HTTP 200 的 cold functionDurationMs=45836。这是函数执行总时长，不是 Vercel 初始化单独耗时，亦没有该调用内各阶段耗时或原始远端健康日志。无法精确拆分该次调用的恢复、资产上传、安装完整性检查、服务启动及预览签发。最近两次实际点击至网关表单的观测上界为 80.464 和 89.246 秒；登录之后至 Python 输出的观测区段最长，含人工和自动化观察时间。见 `online-functional-run-20261223/TIMING.md`。

## 串行调用链与可优化项

| 环节 | 当前实际逻辑 | 离线结论 |
|---|---|---|
| API 入口 | session.ts 检查 Host/Origin、应用 Cookie、请求 action、固定身份、预算与 watchdog 配置 | 保留，不能绕过 |
| 恢复 | openlabs-client.ts GET → 若 stopped 则 POST 一次 → GET 核对 fixed identity/status，以 1 秒间隔轮询，原有 30 秒确认窗口 | 冷启动必须恢复；无固定 30 秒等待，started 即退出。暂不缩短轮询或放宽确认 |
| runtime 资产 | internal-proxy-client.ts 计算 gzip SHA-256，远端探测既有 `.verified` | 缓存命中仅 1 次 exec；缓存未命中需 mkdir、35 次 1024 字符分块、完整性验证解包共额外 37 次 exec。实际 Node gzip 为 26394 字节、base64 35192 字符；更新 Python/JS 资产将触发新哈希，历史是否命中未知。今回只修改 TS，不改变远端资产哈希 |
| 8080 | runtime.py editor → cloud_init.start_existing 核对版本、完整安装树哈希及密码配置，再复用已监听且归属正确的进程或启动一次；内部完整密码 HTTP 健康检查（至少 6 次 loopback HTTP，包括拒绝负例及有效密码） | 不重新安装；安装树校验可能耗时但保留。已有服务可复用；启动轮询最多 30 秒、每次失败后 1 秒，不是固定睡眠 |
| 重复 8080 健康检查 | 通用 Provider 接着调用 waitForCodeServer → editor_check；后者再次验证进程、监听、登录页、配置及全套密码 HTTP | 已删除同一客户端、同一 open 内的重复远端验证，消费 start_existing 成功回执一次。未取得该回执时仍执行独立完整检查；截止时间照常验证。省下 1 次 exec 和至少 7 次 loopback HTTP，真实秒数待测 |
| 8092 租约 | inspect 加锁，活且同 run/Origin/截止且租约有效则复用；否便 claim → 官方 preview → apply | 保留预览绑定、严格 Host/Origin 和密码。apply 只在不存在可复用代理时启动，0.1 秒间隔检测（最多约 3 秒），旧归属服务需要停止时最多约 2 秒；立即就绪即退出。不能从历史证据确定是否走过等待上限 |
| 浏览器 | 一次 open 200 后生成 iframe，经网关和 code-server 密码登录，加载工作台、终端回显 | 保留双重认证；沿用同一获准浏览器上下文、现有 Keychain scoped 密码交付与系统通知。仅当真实登录页存在时请求正确凭证；不绕过 SSO 或用无密码模式 |

本轮在现有 API 日志中增加 `VSCODE_SESSION_TIMING`，与原 requestId/trigger 相关联；记录 sandbox_status、sandbox_start、runtime_probe、runtime_upload（仅 miss）、editor、editor_check（独立检查）、inspect、preview_signing、apply 的耗时和执行结果。远端 receipt 的业务拒绝仍由已有响应诊断识别，timing 的 completed 表示对应调用完成；不记录 URL、argv、Token、密码、Cookie 或响应体。后续合计同 requestId 阶段耗时，与函数总时长比较以估计未覆盖时间，不能将差额全部认定为 Vercel 冷启动。保持原始 watchdog 唯一停机责任。

## 下一轮验收准备

- 先完成普通 Chrome SSO、应用访问授权、空白单元素激活，复用原控制器和 scoped Keychain。提前准备可取得的既有 code-server 密码；新 run 网关密码需由现有控制器安全读取。保持人工登录备选，不自动绕过 SSO/审批。双层登录各自观测起止计入总时间。
- 现有 runner 本地工作区改为在真实终端使用键盘事件，而不是 xterm fill。先执行短 `echo EDITOR_READY`，以实际独立输出为 30 秒终点；再在随机私有新目录 `l1-acceptance-<random>/hello.py` 创建、保存并执行，计算 SHA-256 并核对预期内容，刷新后重新核对同一新文件。目录必须新建成功，避免覆盖既有文件。终端操作若失效但真实工作台仍健康，保留证据并转人工验收；不要因自动化失败而重复 open。编辑器 UI 新建保存可由人工在独立路径补证。
- 只允许一次授权恢复，收集 API 分段、实际两次登录、终端回显与新文件保存证据；达到目标提前进入统一停机，GET 确认 stopped，恢复 Preview 生命周期配置。此次未部署，下一轮运行前须另行授权部署优化后的受保护 Preview，验证已部署新源码且 watchdog 就绪。

## 离线验证

- API 相关 5 个 Vitest 文件 89/89 通过（初次普通沙箱下 localhost TLS listen EPERM，经允许本地监听后全部通过）；显式 NodeNext API 类型检查通过。
- 运行资产哈希保持原五项文件不变；回归验证成功回执只消费一次、无回执走独立检查、截止拒绝、refresh 无启动、密钥及身份限制保持、阶段日志不包含预览链接。
- runner Node 语法检查通过；本地临时目录实际 shell 创建、运行、哈希、拒绝重复创建且原 hello.py 未覆盖通过。真实浏览器双重登录、xterm 输入及 30 秒改善仍待下一轮验真，不声称离线 shell 验证等同编辑器端到端通过。
