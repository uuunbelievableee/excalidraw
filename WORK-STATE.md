# L1 工作快照

更新于 2026-12-29 16:23 +08:00。目标是独立交付可随时开机的线上 Excalidraw 白板 VS Code、评审入口和课程证据。

- 恢复先读 AGENTS.md 和本文件，核实 Git 与运行状态。分支 `learn/l1-redo-20261229`，原版 `4a12effe`，最新实现 `76db5bfc`。HEAD 为仅更新存档的 `docs(l1): checkpoint local acceptance pending OpenLabs approval`，用 `git rev-parse --short HEAD` 取实际哈希。无未提交业务改动。
- 第四阶段完成。原版 139 项与画布回归已有证据，勿重复。接入后构建、类型、静态检查、39 项相关回归、`yarn test:l1` 37 项离线测试通过。证据见 L1-TASK-LOG.md、docs/l1/ACCEPTANCE.md 与 local-editor.png。
- tests/l1/browser.mjs 模拟平台通过授权复用、输入焦点、拖动缩放、刷新恢复、过期续签、限额和撤销。tests/l1/local-editor.mjs 在本机真实 code-server 4.146.0 内保存、执行 Python，Ctrl+C 中断并验证端口关闭。默认终端下刷新再点至输出 3261/3102 毫秒。官方 macOS 程序临时目录 /private/tmp/l1-verify.ye1yk1。预览为模拟。
- 方案在 excalidraw-app/components/VSCode.tsx、api/sandbox.mjs 和 server/。左上角入口 + 原生嵌入，仅保存 #vscode 和类型。关闭定位动画防止输入落入画布。不要放宽普通域名校验、依赖协作右上角、保存预览或将加载当作可操作。正式版靠新 Vercel 项目服务端持有平台凭证、独立口令与 30 天会话。共享一台机器及额度，按需恢复，无本机常驻进程。
- 本机测试服务与临时编辑器均已退出。未查询或操作真实机器，实际状态未知。未推送、部署、发布或操作旧项目。本地开发、测试、文档和本分支本地提交获授权至用户变更。当前无生效的云端、发布或付费授权。已请求一次 15 分钟实验，未获明确回复。真实跨站代理、Linux、WebSocket、30 秒、停机恢复、空闲判定、最终域名与人工验收待验证。
- 正在等待明确实验授权和账号独占确认。下一步按 docs/l1/OPERATIONS.md 先存档再运行 `python3 -B scripts/l1/lab.py --confirm-exclusive-use --mac-prompt`，凭证仅用本机隐藏框。运行 tests/l1/experiment-editor.mjs 限时验收。开发窗口 13 分钟，另留两分钟停机复核，需本机通电联网。拒绝在用机器，验完提前关窗，记录用量与停机结果。后续发布和其他实验另行授权。
