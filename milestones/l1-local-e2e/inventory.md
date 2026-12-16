# 本次归档与 Git 现场

归档基于 `experiment/local-auth-gateway-code-server` 分支，原 HEAD 为
`ca330f0084302973b131be332f1c387ebe89a12c`。本次不合并、不推送、不部署。
完成后的提交由 `milestone/l1-local-e2e-20261216` 标签定位。

## 正式纳入的文件

- 保留并提交原有四个未提交修改：`api/vscode/openlabs-client.ts`、
  `api/vscode/provider.ts`、`api/vscode/openlabs-provider.test.ts`、
  `excalidraw-app/vite.config.mts`。它们包含此前已有的密码认证、登录页检查、
  端口占用保护与后端环境开关传递；归档没有重新改写这些行为。
- `scripts/openlabs-local-vscode-gateway.mjs`：实际成功版本，包含既有
  WebSocket Origin 修复、认证与持久化脱敏日志。
- `scripts/openlabs_runtime.py`、`scripts/openlabs_sandbox.py`：现有 ABC
  依赖的身份校验封装和官方客户端副本。封装禁止 DELETE、限制 GET 重试，
  写请求不自动重试；官方原始客户端另有 create/delete 命令，不能绕过封装使用。
- `scripts/openlabs-gateway-offline-test.cjs`、`scripts/openlabs_runtime_test.py`，
  以及 `scripts/openlabs-rebuild/` 中明确放行的初始化脚本、安装入口校验值和
  离线回归测试。`test_cloud_init.py` 提取原测试中独立的 19 项初始化用例，
  不纳入依赖历史现场路径的绑定测试。
- 本目录的报告、脱敏日志摘要、截图校验值、源文件校验值及 ABC 原样快照。
  `../engineering/scripts/{start,status,stop}.sh` 位于仓库外，实际运行文件保持原样；
  本目录中的副本仅用于版本恢复，不直接执行。

## 仅保留本地、不进入 Git

- `scripts/openlabs-rebuild/runs/`：原始运行记录、状态响应、恢复/预算记录、
  原始截图、实际运行时源码快照。成功轮次为
  `ws-20261216T153351Z-9343cbb2`；截图位置与哈希见 `evidence/screenshots.json`。
- 上述成功轮次的 `accepted-version/source-snapshot.tar.gz`：38 MB 本地完整源码快照，
  SHA-256 为 `93965f22a4de5c5f7b7a8efee0711d78147c5b26f7ef3baed177eb75be45a53c`。
  原始日志和截图有实例信息；Git 中仅保存白名单脱敏摘要与哈希。
- 历史一次性诊断、重建、续期入口与绑定脚本：依赖旧轮次目录、截止时间或
  私有交付材料，不能作为干净检出的正式启动器。它们没有被删除或清理。
- 凭证交付目录、密钥、密码信封、浏览器配置、`.env`、PID/ready/恢复标记、
  `__pycache__`、`node_modules`、云端账户用量原始响应。
- `/private/tmp` 中的诊断/传输/发布脚本和历史副本仍属临时现场材料。
  当前正式 ABC 依赖已指向仓库 `scripts/`，不把整个临时目录批量入库。

`.gitignore` 对重建实验目录采用默认忽略、逐项放行源文件的策略。
本地原始证据不会随 Git 克隆恢复；备份本机时应作为私有材料独立保存。
本次没有重新获取云端文件；不能把截图中的文件内容视为完整云端工作区备份。

## 验证与边界

测试和类型检查结果见 `verification.json`。ABC 快照通过语法与逐字节一致性检查，
没有在本轮执行启动/停止，也没有通过测试虚构新的云端验收结果。
旧恢复标记和历史工程记录未清除。验收记录显示上轮已于北京时间
2026-12-16 23:44:08 通过 GET 确认 stopped；本轮不重新查询云端状态。
