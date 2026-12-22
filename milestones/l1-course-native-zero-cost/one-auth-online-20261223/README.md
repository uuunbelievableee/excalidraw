# 单次授权真实 Preview 验收（2026-12-23 北京时间）

原检查点 `6761b71b`，仅操作 `codex/l1-once-authorized-editor`。本轮授权 15 分钟；独立看门狗在启用 Preview 前就绪，按原预算收尾。初始 GET 固定沙箱 `2026-12-14T18:35:59.828644+00:00` 为 stopped，剩余 6026 秒。

| 项目 | 实测结果 |
|---|---|
| 受保护 Preview、普通 Chrome 应用门禁、空白画布 | 通过 |
| 一次真实 open | 通过，20:38:14.092 UTC 点击，35ms 后发出请求 |
| 会话 API | 失败，浏览器 `net::ERR_ABORTED`，服务端 HTTP 503 |
| 真实票据导航、无需再次输密码、工作台 30 秒 | 未取得实测结果，API 未返回 ready |
| Python、刷新重连、文件持久化 | 本轮未执行 |
| 真实预览票据兼容及未授权拒绝 | 未到达票据阶段；保留此前离线通过证据 |

请求 ID `cb98364135d743b887d04100ece5e4c2`。服务端冷函数总耗时 12.411 秒，sandbox_status 0.540 秒、sandbox_start 1.932 秒、sandbox_status 0.561 秒、runtime_probe 1.162 秒、runtime_upload 8.185 秒（失败），provider 返回 session_unavailable。浏览器组件记录 request_failed；两端证据关联同一请求。当前记录未包含上传更细的失败原因，无依据判断是官方转发或密码认证故障。

20:38:32 UTC 收尾 GET 确认 stopped，使用额度增加 10 秒（4774→4784），剩余 6016 秒。本轮未确认新代理进程归属和成功清理，旧代理日志不作为本轮功能证据；沙箱已停止且本轮启用部署已撤销。20:40:41 UTC 恢复 Preview 完成，部署 `dpl_5yiPDN6k53q2TbPrtypFTtqirUBQ` Ready，来源 `6761b71b`，生命周期及看门狗许可恢复 false，临时 Token、run ID、截止时间移除。旧启用部署查询被拒且部署列表不存在；项目保护 `all_except_custom_domains`，匿名首个响应 302，Production 不变。无新增费用、无第二次实验。

下一步若明确授权继续开发，仅针对真实 runtime_upload 失败分析现有传输阶段及错误证据，并在离线通过后再申请复验。当前仅归档失败结果，未建立线上成功标签。所有历史成功里程碑保留。
