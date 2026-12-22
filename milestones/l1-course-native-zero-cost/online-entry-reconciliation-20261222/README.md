# 线上验收入口不一致：安全收尾

基于部署源码 1783da70，当前受保护 Preview dpl_5NBVVoBNuebqzHSggpgovci1HZ16 Ready；应用密钥轮换后，真实 Chrome 同一上下文只读检查曾确认 authorized=true。

本次代理启动的 1800 秒实验配方停留在隐藏 Token 输入，未收到凭证，没有发送 OpenLabs START 或配置云端 Token。Codex 终端面板打开请求只返回 queued，不能据此宣称用户已能向该进程输入。收到“已输入”后，该进程仍在等待，已用 Ctrl+C 正常退出；未重复启动。

同时发现另一份固定身份控制器记录，预算为 1200 秒，与预期 1800 秒不一致。当前证据不能确认输入落入哪个终端或具体旧入口，不猜测。该控制器的独立看门狗已生成 stop_confirmed 归档：2026-12-22T14:25:00.922923Z GET 确认固定身份 stopped，usedSeconds=492，remainingSeconds=10308。原归档路径 /private/tmp/ai-builder-openlabs-diagnostics/experiment-result-20261222T142500926508Z.json。

先前受限进程探测不足以证明看门狗失效；以最终归档为准，该看门狗确已完成停机。不要将进程可见性问题作为真实看门狗故障根因。

Vercel 只读复核：当前分支没有适用的 OPENLABS_TOKEN 或 OPENLABS_RUN_STOP_AT，仍保留部署保护；最新 Preview Ready，Production ID 保持 dpl_p1K6n8rcj59YGoU6uknbEc2EiitQ。本阶段没有启用的新 Preview，不需撤销部署；没有重复 STOP。原应用访问密钥仍私有保存在本机 0700/0600 目录，仅用于当前分支，不写入本记录。

本轮未触发预定的单次真实会话 open，未取得 Vercel 内工作台、Python、Ctrl+C、拖动缩放或持久化证据，不建立线上功能成功里程碑。不修改业务代码，不自动重开实验。

下一步先由用户确认继续；只使用一个可见的 macOS Terminal，完整运行 /private/tmp/l1-online-acceptance-20261222/run.py。不得再次将 queued 面板当作已就绪终端，也不能并行运行旧 1200 秒入口。须先确认屏幕上真实隐藏输入提示及对应进程，再输入 Token。沙箱启动仍由既有 Provider 单次 open 完成，STOP 仍由原独立看门狗负责。
