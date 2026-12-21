# 课程原生受保护 Preview 阶段验收

- 分支：`deliver/l1-course-native-zero-cost`
- 已部署源码：`a93eb0a5`；GitHub 推送及 Vercel 分支关联已完成。
- 规范入口：https://excalidraw-git-deliver-l1-course-native-zero-cost-unbelievable1.vercel.app
- 部署：`dpl_6hjry2qZRPruPgBVMpj2brjD7YjG`，`READY`。
- 不可变部署地址：https://excalidraw-ppxzm6yur-unbelievable1.vercel.app（应用 API 严格拒绝非规范 Host；请使用上面的分支入口）。

## 实际结果

| 检查 | 实际证据与结果 |
| --- | --- |
| Preview 部署保护 | 项目 `ssoProtection.deploymentType=all_except_custom_domains`；无 Cookie curl 返回 302，Location 为 Vercel SSO，未保存查询参数 |
| 白板 | 普通 Chrome 显示 Excalidraw 和 VS Code 按钮；未创建自动化绕过密钥 |
| 应用未授权 | 浏览器显示 `access_required`；CDN GET 401 |
| 应用授权 | 正常表单提交后 CDN POST 200；同一浏览器状态查询返回 `authorized:true`，GET 200 |
| 精确 Host | 不可变部署域名访问状态 API 返回 `access_denied`，CDN GET 403；规范入口正常 |
| 会话连接 | 实际 POST 503；生命周期 false、无 Lab Token 时的预期安全拒绝。白板的服务不可用提示不是新的编辑器故障证据 |
| 错误 Origin | 相关离线门禁测试通过；本轮未在带 Vercel 授权的线上上下文独立发送错误 Origin POST，不将 Host 403 冒充 Origin 验证 |
| 真实编辑器/Python/30 秒等 | 未运行，不能宣称线上功能通过 |

原始脱敏状态、请求 ID、方法、路径及环境变量元数据见 `PREVIEW-RESULT.json`；没有 Cookie、Token、密码和签名预览链接。浏览器 AX 实际观察记录位于本次工具会话，未归档截图。无 OpenLabs 请求，也没有新的沙箱状态 GET，不据旧记录声称实时 stopped 已核验。

## 配置与隔离

仅本分支 Preview 设置：`VSCODE_SESSION_PROVIDER=openlabs`、固定身份 `2026-12-14T18:35:59.828644+00:00`、`OPENLABS_ALLOW_NEW_SANDBOX=false`、`OPENLABS_SANDBOX_LIFECYCLE_ENABLED=false`、`OPENLABS_CODE_SERVER_AUTH_MODE=password`、`OPENLABS_CODE_SERVER_AUTH_ENABLED=true`、`OPENLABS_SIGNED_PREVIEW_AUTH_ENABLED=false`、精确 `VSCODE_SESSION_ORIGIN`。

`VSCODE_SESSION_ACCESS_KEY` 是本分支独立 64 位十六进制 Secret，服务端使用，没有 VITE 副本。本阶段没有为本分支配置 `OPENLABS_TOKEN`。授权完成后已清理本轮临时密钥文件，并在系统剪贴板仍为该密钥时清空；未读取既有浏览器凭证。浏览器应用会话有一小时有效期，失效后需要受控重新准备访问授权，不能从 Secret 元数据读取明文。

首次 Git 自动部署在缺少完整配置时安全拒绝；为补齐精确 Origin 和分支变量，只重新部署一次。部署来自 Git 已提交版本，未提交研究文件没有上传。Production、master、Mock、方案 B 与已有标签没有修改；没有购买资源或绑定域名。

## 恢复与下一步

本地构建、类型检查和 67 项关键测试通过，详见 `PREVIEW-READINESS.md`。验收记录作为独立本地提交保存，不推送这个纯文档提交，避免再次触发自动部署；线上源码仍是 `a93eb0a5`。

阻塞仍为 `PREVIEW-SECURITY-GATE.md` 中官方预览 HTTP/WS 外层认证的负向验证依据不足。保持密码认证和生命周期关闭，不启动真实实验。取得可信验证方法并满足安全门槛后，再按用户单独授权配置服务端 Lab Token、独立看门狗及有界线上验收。

回滚时继续使用已有历史成功检查点；本阶段 Preview 只需保持当前 false 配置和受保护状态，无需接触 Production。后续任何生命周期启用都需明确授权，不能仅凭分支环境变量关闭推断历史部署已被撤销。
