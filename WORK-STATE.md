# L1 工作快照

更新于 2026-12-29 19:40 +08:00。目标是独立交付可随时开机的线上 Excalidraw 白板 VS Code、评审入口和课程证据。

- 恢复遵循 AGENTS.md。分支 `learn/l1-redo-20261229`，原版 `4a12effe`，首轮实测 `ff2a2455`，最新实现 `af9e9d35`。HEAD 为 `docs(l1): checkpoint recovery test readiness` 存档提交。无未提交业务改动。
- 第六阶段本地复核完成。原版 139 项与画布回归已有证据，勿重复。接入后构建、类型、静态检查、39 项相关回归、`yarn test:l1` 43 项离线测试通过。证据见 L1-TASK-LOG.md、docs/l1/ACCEPTANCE.md 与 local-editor.png。
- tests/l1/browser.mjs 模拟平台通过授权复用、输入焦点、拖动缩放、刷新恢复、过期续签、限额和撤销。tests/l1/local-editor.mjs 在本机真实 code-server 4.146.0 内保存、执行 Python，Ctrl+C 中断并验证端口关闭。预览为模拟。
- 方案在 excalidraw-app/components/VSCode.tsx、api/sandbox.mjs 和 server/。左上角入口 + 原生嵌入，仅保存 #vscode 和类型。关闭定位动画防止输入落入画布。不要放宽普通域名校验、依赖协作右上角、保存预览或将加载当作可操作。正式版靠新 Vercel 项目服务端持有平台凭证、独立口令与 30 天会话。共享一台机器及额度，按需恢复，无本机常驻进程。
- 第五阶段已结束。学员明确授权本机登录钥匙串，已保存并验证读回。2026-12-29 19:11:57 至 19:17:29 +08:00 完成首轮真实实验并确认停机，累计用量 0 → 297 秒。临时入口、守卫和临时授权目录已关闭或清理。单轮授权已用完，未上线、推送或删除。后续实验、发布、推送或付费均需另行授权。本地开发验证及本分支提交仍获准。
- 本地白板与真实 OpenLabs 的 8080 预览和 WebSocket 已通。恢复后首次安装至工作区可见 46.618 秒，首试未读到输出。焦点不等于终端完成启动，改等提示符后 Python 保存、执行、Ctrl+C 和刷新通过。运行中全新浏览器到输出 32.510 秒，刷新再点到输出 23.960 秒。目标未稳定达成。新测试可拆分工作区显示、编辑器输入、终端和实际输出，保留原生 HTTP 缓存。安装后停机恢复、长期文件、真实过期、空闲停机、最终域名与人工验收仍待测。已申请第二轮独占 10 分钟授权，尚未获准或启动。
- 仅在第二轮获准且可独占后，按 docs/l1/OPERATIONS.md 先存档再运行 scripts/l1/lab.py，选 --mac-keychain --confirm-exclusive-use --seconds 480 --resume-only。本机 43173 就绪后运行 tests/l1/experiment-editor.mjs 并加 --verify-restored。完成即 Ctrl+C 关窗，保留两分钟停机回查并存档。
