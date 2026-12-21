# 8080 健康检查离线修复与恢复步骤

状态：暂停真实实验。未请求 OpenLabs、未启动沙箱、未修改 8080、Host 修复、业务架构、Vercel、方案 B 或任何历史里程碑。

## 确认的检查缺陷

此前临时入口只做一次 urllib GET /login，超时 4 秒，命令异常退出后被统一为 proxy_remote_command_failed；没有进程/端口判据、有界启动等待或结构化 HTTP 失败记录。无法据此还原上轮具体退出原因，也不能认定原编辑器没有运行。

## 只读替代逻辑

`scripts/readonly_editor_health.py` 复用原 `cloud_init.py` 的 `process_matches`、`occupied`、`local_request` 和 `health`，没有调用 start/start_existing、安装、停机或认证修改函数。

- ready.json 只作为 starting 提示，不把 ready=true 当作实际就绪。
- 无 PID 且 starting：startup_not_complete；无 PID 且无启动提示：process_not_running。
- PID/命令/二进制身份检查失败：process_identity_unverified；不向未核验进程发送密码。
- 进程通过但端口未监听：port_not_listening。
- 登录页 HTTP 状态、标记或传输异常：http_check_failed，保留 loginHttpStatus / 固定 httpReason。
- 对启动中、端口等待和无凭据 HTTP 未就绪进行有界轮询；默认最多等待 20 秒（每次本地 HTTP 自带 2 秒上限），绝不自动启动服务。
- 登录页准备好后，检查原密码配置权限及认证清单 SHA-256，调用原 health 一次，复用密码拒绝/成功登录及有限同源重定向后的编辑器 200 判据。认证失败不进入轮询，不重复试密码。
- 输出只含状态、固定原因、HTTP 状态码及次数，不记录密码、正文、URL、Cookie 值或任意异常文本。健康检查登录会产生临时内存会话，不写配置、文件或轮换密码。

## 定向结果

9 项离线用例通过：伪 ready 与真实进程冲突；启动中/无进程区别；端口失败不做 HTTP 或认证；HTTP 503/传输异常与脱敏；等待上限且不启动服务；启动->端口->就绪顺序；原密码健康判据只调用一次且配置不变；认证失败不重试；配置变更拒绝认证。

测试命令：`python3 -m unittest scripts.test_readonly_editor_health -v`。仅临时文件、Mock 和假时钟，没有启动真实服务、浏览器或云端资源。

## 已保存的接线与恢复顺序

1. 保留现有 Host 修复与成功证据，不重新做映射探测。下轮真实运行需要新的明确授权，不能执行旧入口自行开始。
2. 复用原控制器和看门狗。先完成固定身份/额度核验，独立看门狗就绪后才能恢复。
3. 原 `/private/tmp/l1-course-probe-execution/proxy_experiment.py` 的 4 秒 GET 已替换为只读检查接线：压缩投放 `readonly_editor_health.py`、原 `cloud_init.py` 与原 `entry-hashes.json` 到临时目录，校验整体 SHA-256 后运行检查，结束即清理临时检查文件。
4. 临时入口的等待设为 15 秒，认证核验最多一次；外层子进程 36 秒、远端命令/请求 40 秒上限。导入/退出异常也输出 health_helper_response_invalid、health_helper_timeout 或健康命令退出码，不再仅留下通用 RuntimeError。上述接线只保存并检查了语法，未在真实沙箱运行。
5. 原运行入口保留 `originalEditorHealth` 的 ready/failureCode/httpReason/状态码/healthCommandExitCode；不 ready 就记录并交给既有看门狗停机，不启动代理或浏览器。不使用旧 proxy-browser-result.json 补充本轮证据。
6. 如果缺少进程，等待机制不会替代启动。仅在用户明确允许恢复原编辑器进程后，才使用现有 `ensure_remote_code_server_ready` / `cloud_init.py --start-existing`，复用已安装版本和密码，禁止重装或重置；再运行只读检查。此操作未在本阶段执行或自动安排。
7. 只有只读检查 ready 后，才按本轮新授权继续 8092 代理链路；最后清理实验代理并 GET 确认 stopped。无自动重试、下一轮或部署。

若机器重启导致临时入口丢失，依据步骤 3 在既有控制器流程内重新投放这三个仓库文件即可，不创建新控制器或另行复制启动实现。原 cloud_init.py 和 entry-hashes.json 本阶段均未修改。
