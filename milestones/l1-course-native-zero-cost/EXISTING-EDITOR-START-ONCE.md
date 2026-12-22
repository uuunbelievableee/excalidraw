# 25 分钟代理真实验收准备

基线 dc218971，保留 Host 修复及全部历史成果。用户本轮明确允许：确认原进程不存在时，复用已验证流程启动一次，不安装或更改密码。

只读健康检查仍默认不启动进程。补充 confirm_process_absent：只检查原固定版本安装路径对应的 /proc 进程及 8080 监听；只返回检查完整性、匹配进程数、端口状态和 absenceConfirmed，不输出命令行、路径或凭证。

现有临时入口的启动门槛为：健康检查失败属于进程/启动类别，检查完整、匹配进程为零、端口未监听。只有同时成立才将 editorStartAttempts 记为 1 并调用原 ensure_remote_code_server_ready；它继续使用 cloud_init.py --start-existing 的原始判据，复用安装和认证配置。失败即保存安全原因与 receipt，并停止，不进行第二次启动。正常就绪则不触发此分支。

新增两项定向测试通过：无进程与匹配进程区分；缺失/不可读 /proc 或已有监听均不确认缺失。没有重跑已通过的 Host、Cookie 或 WebSocket 本地测试。

现有入口已设 total=1500、reserve=300；仍由原独立看门狗负责单次 STOP 和 GET。就绪后验证 8092 官方 HTTPS、匿名 HTTP / WS 拒绝、错误 WS Origin 拒绝、跨站 iframe 两层密码登录、分区 Cookie、工作台双向帧及代理记录的 101。只有全部真实项通过才建立成功里程碑，不把本准备记录视为通过。

浏览器正常密码填充由既有 runner 自动完成，密码只在内存/受控剪贴板短暂使用，不在聊天、参数或日志显示。如果确需人工操作，使用原通知与密码复制函数；独立停机截止不延长。

本轮不修改方案 B、Vercel Preview 或 Production，不新增控制器。无论通过或失败，清理 8092 代理后 STOP + GET 确认；若成功，线上集成仅列为后续任务，不在本轮擅自配置 Vercel。首个关键失败停止，不自动下一轮。

此文件记录准备，尚未输入 Token 或启动沙箱。沿用 /private/tmp/l1-course-probe-execution/run.command；用户授权仅适用于本次 25 分钟实验。
