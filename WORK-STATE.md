# L1 工作快照

更新于 2026-12-29 18:43 +08:00。目标是独立交付可随时开机的线上 Excalidraw 白板 VS Code、评审入口和课程证据。

- 恢复先读 AGENTS.md 和本文件，核实 Git 与运行状态。分支 `learn/l1-redo-20261229`，原版 `4a12effe`，最新实现 `f214805a`，HEAD 为后续存档提交 `docs(l1): record keychain verification and pending storage choice`，用 `git rev-parse --short HEAD` 核对。无未提交业务改动。
- 第四阶段完成。原版 139 项与画布回归已有证据，勿重复。接入后构建、类型、静态检查、39 项相关回归、`yarn test:l1` 42 项离线测试通过。证据见 L1-TASK-LOG.md、docs/l1/ACCEPTANCE.md 与 local-editor.png。
- tests/l1/browser.mjs 模拟平台通过授权复用、输入焦点、拖动缩放、刷新恢复、过期续签、限额和撤销。tests/l1/local-editor.mjs 在本机真实 code-server 4.146.0 内保存、执行 Python，Ctrl+C 中断并验证端口关闭。默认终端下刷新再点至输出 3261/3102 毫秒。官方 macOS 程序临时目录 /private/tmp/l1-verify.ye1yk1。预览为模拟。
- 方案在 excalidraw-app/components/VSCode.tsx、api/sandbox.mjs 和 server/。左上角入口 + 原生嵌入，仅保存 #vscode 和类型。关闭定位动画防止输入落入画布。不要放宽普通域名校验、依赖协作右上角、保存预览或将加载当作可操作。正式版靠新 Vercel 项目服务端持有平台凭证、独立口令与 30 天会话。共享一台机器及额度，按需恢复，无本机常驻进程。
- 第五阶段。学员已授权本轮一次 15 分钟账号独占实验。启动命令被学员中断，核实无进程、窗口、开机申请或守卫目录。未查询真实沙箱，状态未知。尚未消耗本轮计时窗口。无发布、删除、付费或推送授权。本地开发与本分支本地提交至用户变更有效。
- 学员询问本机钥匙串复用。已实现可选模式，辅助程序编译、隐藏框语法和管道验证通过，真实条目尚未读写。前约定仅内存使用，已请求持久保存许可。下一步等选择后按 docs/l1/OPERATIONS.md 使用 scripts/l1/lab.py，选钥匙串用 --mac-keychain，单次用 --mac-prompt。遇在用机器即退出。自守卫预检起 13 分钟关闭入口，预留 2 分钟停机回查。在独占仍有效时仅执行一轮 tests/l1/experiment-editor.mjs，提前 Ctrl+C 收尾并记录用量。禁止自动续期。
