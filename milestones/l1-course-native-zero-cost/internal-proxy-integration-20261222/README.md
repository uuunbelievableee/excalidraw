# 内部代理 Preview 集成准备

基线：8ad72054 / milestone/l1-internal-proxy-https-20261222。沿用 deliver/l1-course-native-zero-cost，不改方案 B 或原实验成功源码。本轮只做集成、离线验证与受保护 Preview 更新；未请求 OpenLabs、未启动沙箱，未配置 Lab Token。

## 集成边界

- 新服务端模式 `VSCODE_SESSION_PROVIDER=openlabs-internal-proxy`，仍返回已有 openlabs 会话结构；既有组件解析、请求合并、iframe 与画布脱敏逻辑复用。
- 仅固定身份 `2026-12-14T18:35:59.828644+00:00`；禁止新建、重装或切换无密码模式。
- 显式 open：已有 SDK 核验身份并单次恢复；投放按 SHA-256 验证的固定运行资产；调用已真实验证的 cloud_init.start_existing，复用现有安装和密码；确认进程、8080 监听和认证后 HTTP 就绪；签发 8092 官方预览并启动内部代理。
- refresh：核验身份及 started 状态，只读检查已有代理/私有租约。有效租约复用；临近到期由文件锁和单次 claim 协调续签；不能恢复沙箱、启动编辑器或重启代理。失败的含糊签发不由 refresh 自动重放。跨实例并发遇到 busy 安全失败，不盲重试。
- 新部署服务是成功实验代理的独立资产副本。保留精确 loopback:8092 入站 Host、公网官方 HTTPS authority、转发头清洗、严格 Origin、双重密码和两层分区 Cookie。仅网关登录的 null Origin 继续进入一次性 nonce + 密码验证，其他路径不放行。
- 代理配置 0600、目录 0700；随机网关密码仅在沙箱私有凭证文件及内存中，不在 API 响应、前端代码或画布。原 code-server 密码不轮换；Lab Token 仅服务端 Secret。临时命令投放中不包含 Lab Token。诊断不输出 URL/Cookie/密码。
- 预览租约在沙箱私有文件中跨 Vercel 冷实例复用。代理每次 HTTP/WS 重新检查配置；到期拒绝并退出，已存在 WS 随进程退出关闭。续签不改变公开 origin 时保留登录状态；origin 改变则清空代理会话，浏览器可能需要重新登录。没有承诺跨主机无缝续期。

## 自动停机衔接

复用 scripts/openlabs_experiment_controller.py 的独立看门狗，增加同一控制器的 `--online-preview-watchdog` 模式，不另建控制器或 STOP 实现。它先 GET 身份/状态/额度，只接受 stopped；隐藏输入一次 Token，经匿名管道交给现有 detached worker。只有 worker ready 后才输出非敏感 runId/cutoff 配置，不发送 START。

新 Provider 除原门禁外，还必须具有 `OPENLABS_WATCHDOG_READY=true`、32 位随机 runId 和最多 30 分钟且未过期的 `OPENLABS_RUN_STOP_AT`。每次远端操作复核截止时间。截止设为看门狗停机阶段前 5 秒，禁止在收尾阶段再次启动。旧启用部署过期后也安全拒绝；结束后仍必须关闭生命周期并重新部署。注意：Vercel 不可变旧部署不会继承新部署的 false 配置。提前结束时，应先撤销/删除本轮启用的 Preview（仅该实验部署，保留 Git 与停用版本），再请求提前 STOP；自动故障收尾则立即停机并随后撤销。未撤销且截止未到时，不能声称旧部署已失去恢复能力。本阶段没有任何启用的新部署。

`WATCHDOG_READY` 是控制端部署前核验后的显式声明，不是 Vercel 对本机进程的实时远程证明。本方案仍需要看门狗主机保持唤醒、联网；不能宣称已经具备无人值守的托管停机保障。若控制主机不可用，禁止开始实验。代理到期退出不等同于沙箱 stopped，最终必须由原看门狗 STOP + GET 确认。

## 离线验证

- 84 项 Vitest：Provider、会话 API/门禁、真实组件回归及新适配器。包括真实官方 exec `result` 响应结构、最终会话返回、8092、固定身份、缺配置拒绝、refresh 不启动、截止过期拒绝。
- 9 项 Python：私有租约跨请求/并发复用、单次续签 claim、含糊签发拒绝、refresh 不启动、文件权限与截止、原启动入口 24 位 attemptId、看门狗未 ready 不发许可。
- 原控制器 39 项离线回归通过；其中 STOP_CONFIRMED 是模拟证据，不是本轮实时沙箱 GET。
- 实际部署服务的本地 HTTP/WS 回归通过：双层认证、伪造 Host/Origin 拒绝、分区 Cookie、101/双向回显、配置续期与到期退出。此处上游是无敏感模拟服务，不冒充真实线上编辑器验收。
- 原 authority 测试与 7 项 Origin 分类回归通过。
- 生产 `yarn build`、项目 `yarn test:typecheck`、显式 API NodeNext 类型检查通过。
- 新增 TypeScript 与 Provider/client 的定向 ESLint 零警告。既有 session.ts 有 4 项既存样式警告，未扩大修改。

## Preview 保持关闭的配置

只作用本开发分支 Preview：

| 项 | 值 / 处理 |
| --- | --- |
| VSCODE_SESSION_PROVIDER | openlabs-internal-proxy |
| OPENLABS_SANDBOX_LIFECYCLE_ENABLED | false |
| OPENLABS_WATCHDOG_READY | false |
| OPENLABS_ALLOW_NEW_SANDBOX | false |
| OPENLABS_EXPECTED_SANDBOX_CREATED_AT | 上述固定身份 |
| OPENLABS_CODE_SERVER_AUTH_MODE | password |
| OPENLABS_CODE_SERVER_AUTH_ENABLED | true |
| OPENLABS_SIGNED_PREVIEW_AUTH_ENABLED | false |
| VSCODE_SESSION_ORIGIN | 既有课程分支 HTTPS canonical alias |
| VSCODE_SESSION_ACCESS_KEY | 保留既有 Sensitive Secret，不读取、不轮换 |
| OPENLABS_TOKEN | 本阶段不存在，最终实验另行授权后仅在本分支配置 Secret |
| OPENLABS_RUN_ID / OPENLABS_RUN_STOP_AT | 本阶段不配置；以后仅取本轮已就绪控制器输出 |

Vercel 配置显式打包五项服务端运行资产；它们不进入 Vite 浏览器代码。部署保护保留 SSO，应用门禁保留原精确 Origin/Host 和签名 Cookie。匿名跳转 SSO 只能证明部署保护，不能证明完整编辑器工作。

## 下一轮（必须另行授权）

1. 预先完成 canonical Preview 的 SSO/应用授权、浏览器及一次人工登录准备。核对部署版本、保护和固定身份；不要引用历史 stopped 当实时状态。
2. 同一人工终端运行：`python3 scripts/openlabs_experiment_controller.py --online-preview-watchdog --budget-seconds 1800 --reserve-seconds 300`。隐藏输入一次 Token，确认 ready；Ctrl+C 使用原 STOP 路径提前收尾。
3. 在本分支 Secret 配置 Lab Token；根据控制器输出设置 runId/cutoff 和 ready=true，仅本分支生命周期=true，部署并核验 Ready。部署耗时也消耗该保守控制窗口，不自动延期；剩余不足则取消。
4. 正常授权调用一次 open。先验证最终会话、8092 登录页及双重登录，再验证真实编辑器、WS 101/双向通信、hello.py、Ctrl+C、刷新文件/元素、拖动缩放和点击到终端回显的 30 秒要求。未实测项目标未通过/未测，不能用 HTTP 200 替代。
5. 需要网关密码时，仅由受控服务端读取沙箱 0600 凭证文件并安全交付；不能把密码加入会话 API 或画布。原 code-server 密码继续沿用现有控制器内存/剪贴板交付。
6. 提前完成先撤销本轮启用的不可变 Preview，再请求原看门狗停机；最迟预算剩 5 分钟收尾。单次 STOP + 有限 GET 确认 stopped，保存脱敏报告。生命周期/ready=false，删除本轮 Token 与 run 配置后重新部署；确认本轮启用版本已撤销或截止已过；仅修改新部署的变量不足以撤销旧部署。

回滚：仅本分支切回本阶段停用的 Preview 或本基线，不移动历史标签，不改 Production。任何云端阶段失败保留首因、进入同一看门狗收尾，不自动重启或下一轮。
