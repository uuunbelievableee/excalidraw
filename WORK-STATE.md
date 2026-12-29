# L1 工作快照

更新于 2026-12-29 21:42 +08:00。目标为线上 Excalidraw 按需启动 VS Code 和独立评审。先读 AGENTS.md，核对 Git、外部资源及授权。

- 第九阶段已完成。分支 `learn/l1-redo-20261229`，原始 `4a12effe`，第二轮云端记录 `fed3331f`，目录优化 `95f2a157`，截图接入 `c57d0532`，部署 `9ead2f4c`。验收脚本 `37843821` 已推送个人 fork 并回查一致。此后仅收尾存档，HEAD 用 git rev-parse HEAD 核实。无待提交业务改动。
- 独立 Hobby 项目 ai-builder-l1-redo-20261229。当前受保护 Preview 为 https://ai-builder-l1-redo-20261229-er7ztlbrw-unbelievable1.vercel.app ，需用有权 Vercel 账号登录。两份 Preview READY，未关联 Git。Vercel 强制首次生产部署，学员额外授权仅一次空白占位页，已用完，禁止再发布 Production。占位无别名，项目变量与临时验收权限均为 0。
- 构建、类型、ESLint、25 项 Node 和 23 项 Python 测试通过。原版 139 项和应用 39 项回归已有记录，不重复基线。预览站实测匿名 302，授权后白板、按钮、四种备用字体、拖动缩放和刷新恢复。点击只发一次请求，503 禁用且不缓存。未启用 OpenLabs，不能用此站验收真实开机。修复前备用字体 404 源于 Vite 插件漏目录。
- 最新证据在 .l1-evidence/。线上 2026-12-29T133129Z-AmjJUM/index.html。本机 2026-12-29T132827Z-hPpeFG/index.html，真实编辑器与模拟平台 01–09 通过，独立无截图轮输入 4.398、提示符 5.799、输出 6.490 秒。故障演练 2026-12-29T133343Z-ifbxFX/index.html。详见 docs/l1/ACCEPTANCE.md、OPERATIONS.md 与 L1-TASK-LOG.md。
- 正式版拟由 Vercel 函数持有密钥和分用户授权，会话 30 天。原生嵌入只存 #vscode 和类型。禁止把加载当成可用。此前第二轮真实恢复输入 44.235 秒、输出 48.850 秒，未达标。最后停机回查 20:11:41 +08:00，累计 396 秒。无本轮新开机，历史实验权限已用完。
- 仅获准本轮 Preview 与安全推送指定分支，保留根 vercel.json 的 Git 禁用规则。常规本地开发有效。不得再用实验凭证、启动或删除沙箱、修改旧项目、发布标签、发信、付费。CLI 69.7.0 在 /private/tmp/l1-delivery.xa7IVH1E/cli，网络使用 Mac 系统代理。
- 下一步获新授权后，独占 15 分钟验证已有机器恢复、性能与双轮留证。真实过期、空闲停机、正式域名、关机后按需使用、学员亲验及最终 GitHub 标签待办。
