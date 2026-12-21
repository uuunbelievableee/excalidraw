# Host 修复后的真实验收：原 8080 只读健康检查中止

基线 9a2198b5；授权预算 1200 秒，reserve=300。固定身份与初始额度检查通过，看门狗就绪后恢复，GET 确认 started。

首个实际失败为 readonly_original_8080_login_health。该前置步骤只执行沙箱内 Python urllib 对 http://127.0.0.1:8080/login 的 GET，不修改配置或启动服务；远端命令退出非零，被现有封装规范化为 proxy_remote_command_failed。

封装没有保留具体退出码及原始错误，不能据此确定连接拒绝、HTTP 错误或其他具体原因，也不能直接断言原编辑器没有运行。本轮没有扩展诊断、重试或擅自启动编辑器。

未签发 8092 预览、未投放或启动代理、未调用浏览器。因此没有 Host 修复、Cookie、登录或 WS 的新验收结果。临时目录里仍存在的 proxy-browser-result.json 为上一轮记录，已按修改时间与本轮阶段排除，不与当前结果混用。

独立看门狗执行单次 STOP 并通过固定身份 GET 确认 stopped；主流程最终 GET 同样为 stopped。usedSeconds 1956 -> 1963，增加 7 秒，remainingSeconds=8837。精确停止时间见 result.json，不将额度值等同于墙钟耗时。运行目录已清理，本轮没有新代理需要清理。

原 8080、方案 B、Vercel Preview、Production 及密码认证均未改动。Host 修复仍仅具备离线验证结果，本轮不能认定真实链路通过。不自动开启下一轮。
