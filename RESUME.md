# L1 恢复入口

## V2 Runtime 上传离线修复

仅 V2 分支复用确认式小块上传，补齐 HTTP 状态、阶段和偏移脱敏诊断。实际资产本地解包、缓存复用及失败路径验证，69/69 定向测试、API 类型检查通过。历史真实错误的精确原因仍未知；不自动启动沙箱。详见[定向修复记录](milestones/l1-course-native-zero-cost/runtime-upload-repair-20261223/README.md)。

## 单次授权真实验收（2026-12-23 北京时间）

`6761b71b` 受保护 Preview 单次 open 已真实发出；浏览器 ERR_ABORTED 与服务端 HTTP 503 关联一致，首个失败阶段 runtime_upload（8.185 秒，函数总耗时 12.411 秒）。票据、工作台及 Python 本轮未到达。GET 确认 stopped、剩余 6016 秒，已撤销启用部署并恢复停用 Preview Ready，临时凭证及许可清理，Production 未变。见[验收报告](milestones/l1-course-native-zero-cost/one-auth-online-20261223/README.md)。不自动重试，保留离线成功检查点及历史线上功能成果。

## 单次授权离线检查点（2026-12-23）

独立分支 `codex/l1-once-authorized-editor` 基于 `a3430b58` 实现短时一次性授权票据，保留密码认证与独立看门狗。真实本地 Chrome/code-server 21/21、Vitest 99/99、Python 10/10，旧密码代理回归通过。详情与下一轮步骤见[单次授权离线验收](milestones/l1-course-native-zero-cost/one-auth-offline-20261223/README.md)。真实官方预览转发与点击 Vs 到工作台可操作 30 秒仍待验证；获得明确运行授权前保持生命周期关闭。

## 课程认证边界复核（2026-12-23）

以原始 L1 Project Brief 第 1、3、6、7、9 节和课程补充邮件为交付标准；目标为白板可访问、一次应用授权后点击 Vs 即可使用编辑器。保留 Token 服务端隔离、应用门禁、固定身份与停机保障。课程签名预览直连模式有原文依据，但尚缺真实外层负向验证，不能直接取消原 8080 密码。推荐复用已验收的内部 8092 代理，为授权 open/refresh 增加短时一次性票据，并在服务器内正常完成原 code-server 密码登录，用户手动只完成应用授权。原双密码模式保留作为默认和回滚。见[认证层复核与最小实施方案](milestones/l1-course-native-zero-cost/COURSE-AUTH-REVIEW.md)。本轮仅决策与交接，无业务代码、部署或云端改动；授权交接的具体改造待明确确认后进行独立离线验证。

## 最新事件驱动冷启动验收（2026-12-23）

本地 runner `--cold-start-only` 已实现正常 SSO 后精确 Keychain scope、同源表单自动填入、失败时原控制器复制/通知，以及一次 Vs 到终端回显计时。现有离线 HTTPS 模拟和取消请求回归通过。真实专用 Chrome 完成应用授权且从空白板实际点击；服务器 open 200、cold 10.904 秒（阶段合计 10.875 秒），浏览器该 POST 无 HTTP 状态且组件 request_failed，未进入真实登录或终端。30 秒目标未通过。19:46:52.742221 UTC 固定身份 GET stopped，剩余 6026 秒，临时代理及启用部署清理、停用 Preview `dpl_CtYySMkGidhZFTAuUYcupphN5fgZ` Ready、保护保持、Production 未变。见[自动化验收记录](milestones/l1-course-native-zero-cost/online-cold-runner-20261223/README.md)。不自动重复实验；保留已完成产品功能及全部里程碑。

## 最新 Vs 工具栏冷启动真实复验（2026-12-23）

用户确认空白画布并仅点击原生 Vs 一次，实际 open 200，cold API 13.338 秒（阶段合计 13.306 秒、8080 就绪 5.699 秒），双层密码登录成功，22 次 WS 101，真实浏览器终端 `echo EDITOR_READY` 回显成功。完整 30 秒仍未通过，人工点击与首次回显时刻不精确。看门狗 19:27:40.558649 UTC GET 确认 stopped，剩余 6152 秒；临时代理清理、启用部署撤销、临时变量清理、停用 Preview `dpl_5JxZ4pBtpbqjcftTDkGCdZN5SxGV` Ready，保护保持、Production 未变。详见[实际计时和证据](milestones/l1-course-native-zero-cost/online-cold-toolbar-20261223/README.md)。保留全部历史里程碑，不自动启动下一轮。

## 最新冷启动自动化复验（2026-12-23）

真实 15 分钟实验已结束，普通 Chrome 系统密码粘贴本地模拟通过、80/80 定向测试通过。6a22d8d4 启用 Preview Ready；已存在元素的启动按钮一次点击未产生任何真实 open，仅见两次 stopped 状态 refresh 503，未启动沙箱，真实 30 秒计时无效。独立 GET 于 19:03:34.542885 UTC 确认 stopped，剩余 6325 秒，额度无变化。停用 Preview `dpl_2QYdUy9dZH8zLafrFkostAnDLN2x` Ready，临时启用版本撤销、临时变量清除、保护保持、Production 未变。见[证据与结论](milestones/l1-course-native-zero-cost/online-cold-automated-20261223/README.md)。如另行获准，使用独立空白画布、原始 Vs 工具栏发起单次 open，启动前监听实际请求。现有成功里程碑保留，不自动下一轮。

## 最新线上新文件验收（2026-12-23）

源码 `6a22d8d4` 实际线上单次 open 200、双重认证、工作台、18 次 WS 101；用户新建保存 `happy.py`、运行输出 `L1_ACCEPTANCE_OK`、刷新保留内容，浏览器截图确认文件及终端。此前 hello.py、Ctrl+C 已通过，累计核心功能验收记录完整。30 秒性能要求仍未完成，真实 API cold invocation 12.477s（阶段合计 12.453s），点击/首次终端回显未精确捕获。固定身份 GET 18:44:46.600105 UTC 确认为 stopped，剩余 6325 秒；已撤销启用部署、清理代理和临时配置，停用 Preview `dpl_562SiS5LkzcV9XChbChcsxWC5c5D` Ready，保护保持且 Production 未变。见[本轮真实验收报告](milestones/l1-course-native-zero-cost/online-new-file-20261223/README.md)。无需重复核心功能实验，不自动启动下一轮。

## 最新线上真实计时（2026-12-23）

优化源码 `6a22d8d4` 已实际部署并完成单次 open HTTP 200、双重密码、iframe 完整工作台。真实函数调用 11.848 秒（hot invocation，沙箱初始 stopped），阶段合计 11.828 秒，8080 就绪验证 5.515 秒为最大单段，runtime 命中且未重复 editor_check。终端回显、新文件保存及刷新未完成，30 秒要求未通过，保留核心功能里程碑。原看门狗 GET 于 18:24:19.936564 UTC 确认 stopped，剩余 6927 秒；临时代理清理，启用部署撤销，停用 Preview `dpl_3Y9SNYgRFEaR13TX7J9aQrPfDR3x` Ready、保护及 Production 未变、临时 keys 移除。详见 [真实计时与证据](milestones/l1-course-native-zero-cost/online-cold-timing-20261223/README.md)。不自动开启下一轮。

## 最新冷启动离线准备（2026-12-23）

已核查 45.836 秒历史函数调用的完整路径，消除同一 open 重复的 8080 全套健康认证和远端 exec，并新增请求 ID 关联阶段耗时。89 项 API 回归及显式类型检查通过；新建独立 hello.py、运行及文件哈希的 shell 离线验证通过。真实冷启动以及编辑器新文件保存仍待验收。详见 [调用链分析与下一轮步骤](milestones/l1-course-native-zero-cost/STARTUP-CALL-CHAIN-20261223.md)。保持现有线上核心功能标签，当前仅本地准备，未部署或启动沙箱。

## 最新线上核心功能里程碑（2026-12-23）

真实 Vercel Preview 已通过双层登录、完整工作台、WebSocket 101 和终端双向交互、既有 hello.py 运行、Ctrl+C、刷新与文件持久化。**尚未通过两项：本轮新建保存独立文件、冷启动 30 秒要求。** 拖动和严格线上热启动未独立补测。

[核心里程碑与配置](milestones/l1-course-native-zero-cost/online-functional-run-20261223/CORE-MILESTONE.md) · [已有冷启动分析](milestones/l1-course-native-zero-cost/online-functional-run-20261223/TIMING.md)。测试源码 1783da70，本地控制器基线 305b673e，停用 Preview `dpl_EePbtj2k9HGT8RtSGNx6ZzREav9P` Ready；启用部署已撤销，生命周期/看门狗许可恢复 false，临时 Token/run 配置已移除。最终固定身份 GET 2026-12-22T17:31:30.750708Z 为 stopped，剩余 7279 秒。此为历史确认，未在本阶段重新查询。

本阶段只归档核心成功里程碑。保留全部历史标签和研究文件，不启动新实验、不部署、不修改架构。以下为历史记录。

状态：真实线上已打通会话 open 200、8092 iframe 与网关表单；提交第一层登录后卡住，未完成工作台/Python 验收。2026-12-22T15:25:34Z 固定身份 GET 确认 stopped，停用 Preview 已 Ready，生命周期/看门狗许可 false、临时 Token 已移除。当前只进行用户授权的本机 Keychain 接入，不自动重启或部署。

最新：[线上实际记录](milestones/l1-course-native-zero-cost/online-run-20261222/README.md)、[Keychain 使用说明](scripts/OPENLABS_KEYCHAIN.md)。仅课程 Preview 访问密钥已实际迁移；Lab Token 首次隐藏导入、code-server/本轮网关首次可信读取后方可缓存，不为填缓存启动沙箱。

最新恢复说明：[内部代理集成记录](milestones/l1-course-native-zero-cost/internal-proxy-integration-20261222/README.md)。部署实际结果在同目录 DEPLOYMENT.json。下方旧时间线是历史记录，以本条及最新集成记录为准。保留 8ad72054、内部 HTTPS 成功标签与方案 B 全部里程碑。

## 当前成果

- 工作分支：`deliver/l1-course-native-zero-cost`。
- 最新部署源码：`1783da70`（集成提交 `0fa2b753`），Preview Ready；脱敏配置及访问保护证据见最新集成目录。旧 `a93eb0a5` 仅为历史部署。
- Preview：[课程白板](https://excalidraw-git-deliver-l1-course-native-zero-cost-unbelievable1.vercel.app)。最近归档状态为 Ready，保留 Vercel SSO 和应用访问门禁。
- 当前生产构建、项目/API 类型检查、84 项 Vitest、9 项租约/接线测试及原控制器 39 项回归通过。
- 线上已确认：匿名访问跳转 SSO；应用未授权 401、授权成功 200、非规范 Host 403。错误 Origin 已有离线覆盖，尚未独立线上验证。
- 生命周期关闭时会话 POST 503 是预期安全拒绝，不代表真实编辑器验收通过。
- 保留 `milestone/l1-course-preview-gated-20261221`、方案 B 成功提交 `5ac2c510`、`milestone/l1-scheme-b-local-functional-20261221` 及全部历史里程碑。

## 当前保持关闭的配置

仅本分支 Preview：`VSCODE_SESSION_PROVIDER=openlabs-internal-proxy`、`OPENLABS_WATCHDOG_READY=false`、`OPENLABS_SANDBOX_LIFECYCLE_ENABLED=false`、`OPENLABS_ALLOW_NEW_SANDBOX=false`、`OPENLABS_CODE_SERVER_AUTH_MODE=password`、`OPENLABS_CODE_SERVER_AUTH_ENABLED=true`、`OPENLABS_SIGNED_PREVIEW_AUTH_ENABLED=false`。不配置 `OPENLABS_TOKEN`。

固定沙箱身份：`2026-12-14T18:35:59.828644+00:00`。保留精确 HTTPS Origin 和服务端应用 Secret，不读取或输出凭证。临时密钥副本已清理；浏览器应用授权约一小时有效，恢复时需重新核验。

本阶段未请求 OpenLabs，也没有新的实时 stopped GET。最后归档停机证据见安全门槛报告，不用历史结果推断实时状态。

## 历史签名预览认证门槛（当前不切换无密码模式）

当前内部代理保留双重密码，不以官方预览独立承担认证；该历史门槛不再阻塞本次集成。最终真实线上功能验收仍需用户另行授权。以下为历史未决事项：

**OpenLabs 官方预览认证确认**：需要可信的 HTTP/WebSocket 缺少及无效预览凭据验证方法、预期拒绝行为，以及官方签名预览是否足以独立承担课程编辑器的访问保护。有效期、续签与撤销说明属于同一项确认。管理 API 或 code-server 自身的认证拒绝不能替代预览代理证据；不猜改签名 URL。

具体问题和现有证据见 [安全门槛报告](milestones/l1-course-native-zero-cost/PREVIEW-SECURITY-GATE.md)。未代发任何询问信息。

## 历史执行顺序（本轮以最新集成记录为准）

1. 由用户明确要求恢复；先阅读本文件及下列证据，核对分支、提交、工作区和现有部署保护。不清理或覆盖已有未提交研究文件，不重复已完成的架构调研或本地功能实验。
2. 归档官方确认；按已有探针和判定标准确认安全门槛。若仍需真实安全核验，先取得独立限时授权，继续保留密码认证。证据不足则仍停在本门槛。
3. 安全门槛通过后，准备明确的认证模式切换及回滚方案；取得用户对真实部署、认证切换和沙箱运行的授权，再仅配置本分支服务端 Secret。等待本身不构成授权。
4. 实验前完成 Vercel SSO、应用授权、浏览器准备、固定身份与额度核验，复用现有控制器及独立看门狗；看门狗就绪后才允许恢复。不要复用已结束实验的截止时间。
5. 在批准的预算内验收 VS Code 加载、真实 WebSocket、30 秒启动要求、Python、Ctrl+C、拖动缩放和刷新持久化；区分人工与自动证据。不以 HTTP 200 代替功能通过。
6. 按预算预留停机时间，单次 STOP 后有限 GET 确认 stopped，关闭生命周期并核查本轮启用的旧部署；归档结果，仅对实际通过项目建立里程碑。不自动开启下一轮。

## 记录与 Git 保存规则

- [部署验收](milestones/l1-course-native-zero-cost/PREVIEW-RESULT.md)及[脱敏 HTTP 证据](milestones/l1-course-native-zero-cost/PREVIEW-RESULT.json)
- [构建与测试记录](milestones/l1-course-native-zero-cost/PREVIEW-READINESS.md)、[交付计划](milestones/l1-course-native-zero-cost/DELIVERY-PLAN.md)
- 纯交接文档提交仅本地保存，不推送、不触发新部署；远端已部署代码为 `1783da70`。保留所有其他修改、研究文件、证据和配置，不进行 reset、clean 或标签覆盖。

本交接仅更新文档，没有重新查询部署、修改配置、启动沙箱或运行测试。

## 最新实验补充：2026-12-21

用户授权无需等待官方回复即可执行无敏感数据探针。该轮在恢复确认阶段以 RuntimeError 提前结束，未部署探针、未签发预览，访问控制仍为证据不足，未切换认证。独立看门狗观测到启动后单次 STOP，2026-12-21T14:07:17.353004Z GET 确认 stopped，剩余 8943 秒。具体异常原因未被保留，不猜测根因。见[本轮报告](milestones/l1-course-native-zero-cost/probe-run-20261221/README.md)及脱敏 JSON。没有自动重试；下一步仅为离线补齐既有恢复确认原因码，再由用户决定是否重新授权。

最新离线进展：恢复确认的安全异常分类、HTTP 状态及分段持久化已接回既有控制器，10 项定向测试通过；见[最小修复记录](milestones/l1-course-native-zero-cost/RESUME-DIAGNOSTIC-FIX.md)。上轮真实根因仍不可追溯，仅具备定向复验取证条件。本轮未请求 OpenLabs、未重新部署，不自动启动实验。

最新真实结果：基于 fe44e036 的 600 秒授权探针实验已结束。固定身份恢复确认成功；有效签名预览 HTTP 200、WebSocket 101 及固定回显通过。独立看门狗单次 STOP，最终 GET 确认 stopped，剩余 8927 秒，额度增加 16 秒。缺少／无效凭据负例尚无可信构造方法，访问控制仍为证据不足，不切换密码认证、不自动继续实验。见[实际证据](milestones/l1-course-native-zero-cost/probe-run-20261221T171934Z/README.md)。无需重复本轮已通过的有效链接测试。

最终负向条件核对（基线 7d20505e）：现有已核验接口仍未提供可信无凭据／无效凭据方法或自定义短 TTL。有效 HTTP/WS 证据完整保留；负例未执行，不把停机或探针退出当认证拒绝。本次未启动沙箱或修改认证，按任务要求停止。最新结论见 PREVIEW-SECURITY-GATE.md 顶部。

本地分区 Cookie 定向验证已结束：使用真实 code-server 4.146.0，跨站 iframe 密码登录与工作台双向 WS 帧已观察，匿名及错误 Origin 被拒绝，未取消密码。原始自动判定仍 false（未独立捕获工作台 101）；仅使用 localhost Secure-cookie 例外，尚未证明官方公网 HTTPS 兼容性或全部来源边界，不据此部署。见[局部可行性记录](milestones/l1-course-native-zero-cost/partitioned-cookie-real-local/README.md)。测试服务均结束，无云端实验。

最新云端内部代理实验（基线 9700f057）已结束：原 8080 密码编辑器内部检查通过；8092 官方 HTTPS 首请求触发实验代理自身 host_mismatch，返回 403，未进入 Cookie/登录/WS 或 Vercel 集成。实验代理已清理，独立看门狗单次 STOP、最终 GET 确认 stopped，剩余 8866 秒。未放宽 Host 校验、未修改原安全配置，不自动重试。见[真实失败证据](milestones/l1-course-native-zero-cost/internal-proxy-run-20261221T185548Z/README.md)。

最新五分钟映射实验已完成：单次官方 HTTPS GET 与随机请求 ID 对应日志证明，入站 Host 为 loopback 类、显式端口 8092，公网预期为 HTTPS/443；单项 X-Forwarded-Host 与公网预期精确匹配。需要区分内部 authority 与公网 authority，但转发头可信边界尚未验证，本轮未放宽校验。代理已清理，单次 STOP + GET 确认 stopped，剩余 8844 秒，使用增加 22 秒。见[映射证据](milestones/l1-course-native-zero-cost/host-mapping-20261221T204517Z/README.md)。不自动重试；后续最小工作为经授权的安全映射适配，不以等待课程回复作为本项修复前置条件。

最新验收（基线 9a2198b5）在原 8080 登录页的只读健康命令退出非零时停止，未签发预览或启动代理，尚未验证 Host 修复。具体远端错误未保留，不能断言服务未运行；上一轮浏览器结果已明确排除。单次 STOP 后最终 GET 确认 stopped，剩余 8837 秒，使用增加 7 秒。见[真实收尾记录](milestones/l1-course-native-zero-cost/internal-proxy-run-20261221T205450Z/README.md)。原配置未变，不自动重试或启动 8080。

最新离线修复：仅替换一次性 8080 GET 为实际进程/端口/HTTP 分段判据与有界等待，复用原 cloud_init 健康函数；9 项定向测试通过，未请求 OpenLabs 或启动服务。新只读检查不会自动启动缺失进程，启动原编辑器需另行明确授权。恢复步骤见 [EDITOR-READINESS-RESUME.md](milestones/l1-course-native-zero-cost/EDITOR-READINESS-RESUME.md)。

最新 25 分钟验收已提前结束：确认原进程缺失后单次启动成功，原密码配置未变；8092 官方预览取得匿名 HTTP/WS 401、错误 WS Origin 403，未再记录 host_mismatch。浏览器在跨站文档加载阶段报 ERR_HTTP_RESPONSE_CODE_FAILURE，未到密码提交/Cookie/授权后 WS，失败文档来源类别与 HTTP 状态未保留，不能判断具体故障层。代理已清理，最终 GET stopped，剩余 10705 秒、使用 95 秒。见[本轮真实证据](milestones/l1-course-native-zero-cost/internal-proxy-run-20261222T014744Z/README.md)。不建立完整链路里程碑，不自动下一轮。

最新文档加载离线核查：历史配置在真实本地 Chrome 复现父页面 HTTP 502、无重定向；Playwright 追加末尾 <-loopback> 使本地父页面经网络代理。仅修正绕过顺序后父页面恢复 200，已接入原临时 runner 并补齐脱敏文档分类/状态/重定向取证。401 表单确实可见，临时 200 对照没有改善，不改登录响应或认证。真实 Chrome 无头模式 + 真 code-server 密码、资源拒绝、Cookie、代理侧 WS 101 及双向帧回归通过；可见模式的表单自动提交仍未通过，不能宣称完全修复。详见[本地回归报告](milestones/l1-course-native-zero-cost/iframe-document-offline-20261222/README.md)。本轮已停，不启动云端；下轮须新授权并先确认浏览器模式与交互预检。

最新真实无头代理实验已结束：父页面200、官方预览iframe GET401，表单确实提交；首个失败为 POST /_local-gateway-login ->403，代理 reason=origin_mismatch，密码与 Cookie 尚未校验，授权后 WS 未测。入站 Origin 的安全分类未记录，不能判断缺失/null/重写，未放宽规则。代理已清理，单次STOP+GET确认 stopped，剩余10581秒、使用增加124秒。见[真实证据](milestones/l1-course-native-zero-cost/headless-proxy-run-20261222T021942Z/README.md)。无成功里程碑、无自动重试，本轮未用剪贴板传递凭证。

最新成功：代码 8fd017ee 的真实内部代理链路通过。网关303、code-server密码登录302后工作台200，两层分区Cookie、匿名HTTP/WS401、错误WS Origin403、代理侧两次101及浏览器85发送/129接收帧实际通过；两端确认合法登录 Origin:null，经一次性challenge+密码验证而非无条件放行。实验代理已清理，2026-12-22T11:48:54.960422Z GET确认stopped，剩余10445秒，使用增加136秒。见[成功证据与集成边界](milestones/l1-course-native-zero-cost/internal-proxy-success-20261222/README.md)。仅内部链路成功，不是Vercel白板/Python/30秒完整验收，仍不修改Vercel或自动启动下一轮。
