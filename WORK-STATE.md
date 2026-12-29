# L1 工作快照

2026-12-30 01:31 +08:00。第十三阶段，修复后首次在真实云端复测终端与刷新。目标为独立评审从线上白板随时启动 VS Code，输入和新终端均 ≤30 秒。

- 工作树 excalidraw-l1-redo，分支 learn/l1-redo-20261229。学员所列 58d9a64c 是更早起点，阶段起点 45e38631，已核对保留修复 65c44800。标准应用自 0be9adb8 未变。安全 Preview https://ai-builder-l1-redo-20261229-kygyvqres-unbelievable1.vercel.app 受保护，开机禁用。上一轮两个临时部署已撤，项目变量与临时访问权限均为 0。既有基线不重复。
- 上轮已用完，连续两次 GET stopped、540→587 秒，证据 .l1-evidence/2026-12-29T155044Z-d5ko6en9/index.html。云端首键 17.898、整行 18.001 秒，终端焦点后旧辅助视图检查超时。Linux 浏览器模拟换用 Open Accessible View 后通过，报告 .l1-evidence/2026-12-29T160428Z-Cf2khY/index.html。
- 学员本次新授权独立项目 ai-builder-l1-redo-20261229 的受保护 Preview 与修复后一次独占真实恢复，总 15 分钟含 13 分钟操作和 2 分钟停机余量。此前所有实验目录不可复用。禁止改 Production、绑定域名、推送、发件、覆盖用户文件、重建、删机或付费。尚未使用本次开机授权。
- 本次唯一私有目录 /private/tmp/l1-review-mquryrcx，仅读取安全标记、result.json 和证据路径。中断后先核实云端、守卫、guard.lock 和 start.pending；若已有标记禁止重复启动。只撤本轮标记匹配的临时部署。任何停机未确认立即通知学员。
- 新增终端焦点与换行检查、主脚本执行归因、附件故障和预检拒绝收尾。45 Node、39 Python 和 ESLint 通过。最新本机 Linux 模拟截图 9/9，.l1-evidence/2026-12-29T172857Z-7BT39u/index.html。临时受保护浏览器已部署，安全 Preview 302/401，授权白板 200，开机 503。撤销后验证 302。尚无真实启动许可、实验应用。下一步临时部署、预检、单次双轮验收和停机。
