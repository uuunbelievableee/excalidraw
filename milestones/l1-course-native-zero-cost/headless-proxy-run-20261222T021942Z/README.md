# 真实无头代理验收：登录 POST 的 Origin 校验拒绝

基于 228c1ec0 的本地无头验证，准备检查点 babecdc1。授权 1200 秒、reserve=300；本轮提前结束。没有继续处理可见模式、改变密码认证、Host/Origin 接受规则、方案 B、Vercel 或 Production。

## 已取得的实际结果

- 固定身份及额度 GET 匹配。初始 stopped，usedSeconds=95，remainingSeconds=10705。独立看门狗就绪后恢复。
- 确认原编辑器进程不存在、8080 未监听后，仅启动一次原安装；进程与端口就绪、登录及认证后编辑器均 HTTP 200，原密码配置未变。
- 8092 代理的匿名 HTTP 401、匿名 WS 401、错误 WS Origin 403 实际通过。
- 修正后的 loopback 代理绕过生效：本地父文档 HTTP 200，官方预览 iframe GET / 为 401 HTML；没有重定向或 document 网络错误。Chrome 无头表单自动化实际发送了 POST。
- 首个失败请求：POST /_local-gateway-login，官方预览来源，HTTP 403、无重定向。代理日志对应 rejected / origin_mismatch，发生在密码/challenge 校验之前；不是错误密码或 Cookie 拒绝的证据。
- 未到 code-server 登录、Set-Cookie、工作台、授权后 WS 101 或双向帧。因此不建立真实链路成功里程碑。

## 确切结论与限制

本轮已排除此前的父文档代理 502 和可见模式未提交问题。新的首个失败位于实验代理的严格 Origin 校验。

该校验同时要求内部 Host 白名单和公网 exact Origin；HTTP 通路首先已通过独立 Host 检查，随后才记 origin_mismatch。本轮没有保存实际 Origin 的存在/规范化/来源类别，无法判断是缺失、opaque null、官方链路重写或其他不一致，不猜测、不直接允许 null 或任意转发头。

原执行报告 failedAt 是后续日志收集阶段；真正首个失败采用浏览器 firstFailurePhase、POST HTTP 403 和代理固定原因三者关联。浏览器等待 code-server 登录页的 TimeoutError 是该拒绝后的结果，不能当作首个原因。

如另行授权排查，最小缺口是对入站 Origin 进行不含值的分类与客户端预期进行对照，不需要重跑已通过的 Host 或本地密码测试。本轮不实施该修改、不重试、不自动启动下一轮。

## 凭证与收尾

Lab Token 和取回的原 code-server 密码通过控制器、独立看门狗、匿名 stdin 管道及新无头浏览器上下文的必要内存使用。实验网关密码在沙箱内生成，通过权限 0600 的临时启动配置交给代理，读取后立即删除该配置，随后只保留运行内存。未使用剪贴板、命令参数、凭证环境变量、HAR、持久化浏览器状态或验收记录保存值。原 code-server 自有密码配置按要求保留；归档脚本只包含程序，不包含运行时输入。

实验代理及其临时配置/源码/日志已清理。独立看门狗单次 STOP 后 GET 确认 stopped，主流程最终 GET 同样确认 stopped，运行目录已清理。最终 usedSeconds=219、remainingSeconds=10581，本轮使用增加 124 秒，不等于完整墙钟耗时。准确时间见 result.json 中 finalGet.observedAt。

result.json 为脱敏主执行、独立看门狗和浏览器证据；proxy_browser.cjs / proxy_experiment.py 是本轮实际使用的原入口步骤快照，不是新控制器或正式部署入口。原 8080 配置、Host 修复及所有历史成功里程碑保留。
