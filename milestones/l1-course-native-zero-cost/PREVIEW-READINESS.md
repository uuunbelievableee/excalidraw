# 课程原生 Preview 准备

分支 `deliver/l1-course-native-zero-cost`；保留方案 B 的 `5ac2c510` 和所有历史标签。

必要改动：显式点击 Vs 发起一次 open，组件复用已解析请求；恢复画布与后台刷新只发 refresh。共享响应及 StrictMode 回归覆盖。远端启动命令补充课程要求的 `--disable-workspace-trust`，保留密码模式和原认证机制。

本地检查：生产构建与类型检查通过；会话门禁、会话服务、Provider、VscodeEmbed 共 67 项测试通过。新增用例修正为每次 HTTP 请求使用独立响应体后，5 项组件测试通过。构建仍有原有字体、Browserslist 和 chunk 警告；不声明全仓库 lint 清零。

部署隔离：从已提交源码快照部署现有项目的 Preview，排除工作区未提交研究文件；使用本分支专属环境变量和应用 Secret，不改 Production、Mock 或历史 B 配置。禁止 `--prod` 和创建 Deployment Protection bypass key。默认 Vercel 域名启用官方 SSO 保护。

配置要求：provider=openlabs；固定身份=2026-12-14T18:35:59.828644+00:00；allowNew=false；lifecycle=false；authMode=password；authEnabled=true；signedPreviewAuth=false；精确 HTTPS Origin；64 位十六进制应用密钥存为分支 Secret。本阶段不复制旧分支 Lab Token、不在浏览器或 VITE 变量存凭证。无 Token 且生命周期关闭时 Provider 安全拒绝。

待线上核实：匿名访问由 Vercel 拒绝；正常 SSO 会话可加载白板；应用未授权 401、错误 Origin 403；授权成功后 open/refresh 503 是本阶段预期安全拒绝，不代表编辑器功能通过。

阻塞：官方缺少/无效预览凭据的可信 HTTP/WS 负向验证方法仍不明确，详见 PREVIEW-SECURITY-GATE.md。不得移除 code-server 密码认证或开启真实实验。30 秒、Python、Ctrl+C、拖动缩放、刷新持久化均待后续独立授权线上验收。
