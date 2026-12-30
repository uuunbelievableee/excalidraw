# Guidelines

- For new DOM/browser API usage, use `app.ownerDocument` and `app.ownerWindow` instead of globals; without `app`, derive them from the mounted node's `ownerDocument` and its `defaultView`.
- When overriding properties of an existing type, prefer `Merge<Base, Overrides>` from `@excalidraw/common/utility-types` over `Omit<Base, keyof Overrides> & Overrides`.

## AI Builder L1 独立开发

- 本次仅在 `excalidraw-l1-redo` 的 `learn/l1-redo-20261229` 分支，从 `4a12effe9a774816dcdaf2cd9d40adf3c246c9b5` 推进。保留既有项目、分支、标签和部署，不查阅或移植旧实验。课程原文、补充邮件和仓库基线说明在 `~/Downloads/L1-Restart/materials/`。
- 目标为可独立评审的 Excalidraw 白板。授权用户点击 Vs 后，由 Vercel 函数按需创建或恢复 OpenLabs 沙箱里的 code-server。授权会话可复用，正式运行独立于开发者设备、会话和手工时间窗口。首选课程资源，保持单机和原生保存格式。
- 本地开发、依赖、模拟、回归、文档与本分支本地提交已获授权。触发真实云端实验前，集中说明假设、权限、预算、时间、独立截止停机、检查指标并取得当次明确授权。先核实机器没有他人使用。结束时保留文件停机、回查状态并记录用量。旧授权不延续。上线、推送、发布标签、删除、付费、改动既有远端或不可逆操作需另获明确授权。
- 服务端限定来源、会话、操作、端口和预览主机。打开、导入、恢复白板均不能自行开机。临时预览地址只在运行时使用。密钥、密码、认证头、会话、完整签名链接不得进入仓库、日志、聊天、截图或存档。排查使用脱敏状态和计时，避免倾印环境或原始响应。
- 每轮先写出可验证的假设并优先程序化本地复现，定位根因再做最小修正。同一问题三次连续失败后重新评估。保留已验证基线。使用隔离浏览器会话，构建产物与源码检查分开进行。
- 当前以独立项目默认 Production 域 `ai-builder-l1-redo-20261229.vercel.app` 正式上线和验收。课程子域、DNS 验证和发信暂缓，仅作最终提交待办。确认白板与按钮、点击到实际键盘输入和终端可操作 ≤30 秒、移动与缩放、保存并执行 hello.py、Ctrl+C 中断服务、刷新后元素与文件恢复、预览过期可恢复。冷安装、停机恢复、热启动分开记录。另检授权拒绝、连续点击、额度、空闲停机和开发者设备离线。模拟、真实和学员亲验分别标记。
- 恢复顺序为本文件 → WORK-STATE.md → 核对分支、HEAD、工作树、在跑资源及授权 → 按需查 L1-TASK-LOG.md 和源码。实况优先，继续未完成步骤。重要决策、故障、阶段、检查点、实验前后、长耗时操作前及暂停或压缩前更新存档。WORK-STATE.md 覆盖写入，原则上 1500 字以内。L1-TASK-LOG.md 追加决策、证据、问题与评审。快照记录最近代码提交，并用 `git rev-parse HEAD` 核实后续记录提交，避免哈希自引用。
- 在授权范围内自主推进。仅重大里程碑、登录或授权、实质阻塞、重大取舍和人工验收集中通知学员。交付物含源码、仓库与发布标签、线上地址、评审入口、任务记录、验收与性能报告、部署/使用/恢复说明及已知限制。
- 已验证的经验。恢复元素时关闭定位动画，等浏览器实际取得焦点后输入。验收在新终端执行 Python 并读回输出，工作区出现和 iframe 加载仅作中间计时。临时实验需区分启动被拒、结果不明和已受理，停机回查覆盖最后一次请求的在途时间。不用明文回显替代隐藏输入。
- 本机持久保存凭证须经学员明确选择。仅用本项目登录钥匙串条目，不搜索历史凭证。拒绝访问或取消时中止。凭证复用不延续实验授权。任何实验均先确认本轮范围、独占和截止时间，停止与复核只依赖独立守卫已持有的凭证。
- 真实浏览器计时需分清点击、提交授权、编辑器输入、终端提示符与实际命令输出。当前 Playwright 路由拦截会关闭 HTTP 缓存，模拟拦截和自然缓存的结果应单列。终端获得焦点可能早于远端 shell 就绪，输入前验证提示符。
- 发布前按 docs/l1/OPERATIONS.md 从干净检查点生成独立候选目录，核对构建版本和文件清单。CLI 69.7.0 的 deploy --dry 在空配置下也要求登录。不得用真实临时部署替代预检。先验证无凭证时接口关闭，再按授权仅配置新项目 Production。验收时核实当前可见文件与本次终端命令的输出。
- 实验用独立的 `.l1-evidence/` 子目录和可离线打开的 index.html，禁止跟踪、上传、覆盖历史证据。按 01 白板、02 启动、03 工作台、04 保存、05 运行、06 中断、07 移动缩放、08 刷新重开、09 复跑、10 异常采集。新浏览器与测试文件隔离个人数据，屏蔽输入框、其他站点和敏感区域。异常仅保存安全画面和预设诊断，无法保证隐私时不截。禁止原始日志、追踪包、用户目录和完整请求。以 DOM、网络状态、文件和终端回读交叉验证。未实测项列为未验证。
- 截图与性能分轮。先独立测量无截图点击到输入与新终端提示符，再用新会话记录画面。分别标出本机模拟平台、真实平台、线上 Preview 门禁、最终站点和学员亲验，禁止将不同轮次或环境拼成同一次成功。将报告路径及失败原因更新到工作快照和任务日志。
- 本分支在 vercel.json 禁用 Git 自动部署，保留此限制。推送前核实关联项目根目录和工作流。独立 Preview 仅用明确的项目和 preview 目标，保持 Vercel 访问保护。Production、正式域名、平台凭证转交与真实开机各自以学员授权范围为准。
- 已安装的机器恢复时先检查现有配置、服务锁和健康状态，再签发预览。每次打开至多提交一次开机，首次 GET 立即确认。不同预览来源下不能假设浏览器缓存命中。保留下载体积、首字节到响应结束、首键与整行回读、提示符和回显的独立计时，禁止记录资源 URL。
- 正式入口变更后，用 `node tests/l1/production.mjs` 做离线浏览器验收。覆盖生产配置、无授权零开机、跨函数实例复用、独立撤销、到期续签、额度拦截。它不能替代真实域名、开发机离线或平台空闲停机实测。
- 限时 Preview 实验必须与标准候选包隔离。部署前演练临时权限的撤销。单独批准后才可创建短期受保护应用和浏览器，先无开机预检，再由独立守卫放行。跨上下文先核对本轮 guard.lock、start.pending、result.json 与部署清理状态，已签发启动许可绝不重发。只撤掉本轮创建且项目、角色、标记完全匹配的临时资源。不要用新分享链接挤掉已有分享。区分官方自动化访问与真人分享。
- Linux 浏览器已复现终端获焦后快捷键未调出文本，改走命令面板的 Open Accessible View。远端变更前运行 --linux-client 本机回归。首键、整行、服务端和网络计时逐段留存，不等 Python 输出才报告。失败轮次也要保留已验证数字，异常截图不重复计为功能失败。

- 云端恢复旧终端可能切换活动分组。标记新终端并核实焦点，辅助视图超时只重读一次，禁止重发命令。几何验收应等待存储和实际边界稳定超过 300 毫秒保存防抖时间，再严格核对白板坐标及标识。异常记录 10 不重复计入功能失败。仅在截图轮测几何与导出。已有停机机器没有有效额度数据时拒绝恢复。

- 回读复跑结果时，辅助视图可能保留 hello 而舍弃命令回显。使用只在本次 Python 成功后输出的随机标记关联证据，按行检查 hello 与标记。无回传图片时可报告已核实的阶段，不把缺少图片记为产品失败或假定截图已存。
- 用 BACKLOG.md 记录每个交付项、当前实测和外部依赖。登记每轮授权用途及消耗，与停机证据一起更新。DNS 回复只发本项目域名与验证值，优先使用课程补充邮件原线程。

# Crowdin (translations)

Crowdin is the source of truth for `packages/excalidraw/locales/*.json` (except `en.json`). The GitHub integration reads `en.json` from `master` (Crowdin branch `master`, hence `-b master` on every CLI command) and pushes translations to `l10n_master`; edits committed straight to locale files are overwritten on its next sync.

Workflow for changing translations:

1. Check out `l10n_master` and pull. Older locale files would be imported as extra translations and can override translators' newer fixes.
2. Edit the locale JSON files; keep `{{placeholders}}` and tags intact.
3. Upload each edited language: `crowdin upload translations -b master -l <lang> --import-eq-suggestions --preserve-hierarchy`.
   - `--preserve-hierarchy` is required: without it the CLI looks for `en.json` at the root of the Crowdin branch and fails ("Source file … does not exist"), even though `--dryrun` passes.
   - `-l` takes one language (repeated flags keep only the last); without it, every language is uploaded.
   - `--import-eq-suggestions` keeps translations identical to the English source (key names like `Ctrl`, `Tab`, product names); otherwise Crowdin skips them as untranslated.
   - Uploads land as unapproved suggestions. A string with an approved translation keeps exporting the approved one, so changing an approved translation also needs an approval (Crowdin editor, or the API: add the translation, then `POST /approvals`).
4. Sync back: `crowdin download -b master` in the same checkout. The output matches the integration's files byte for byte, so its next sync finds nothing to push.
5. Check `git diff`: the edited files should match your edits exactly (a mismatch means Crowdin still exports another translation). Commit and push to `l10n_master`; CI recomputes `percentages.json`.
- 在独立默认域验收时，新浏览器先直接请求公开首页、匿名会话与错误口令。Vercel 测试权限只给管理请求。正式用户独立于限时验收身份，禁止把 assessment 放入普通用户列表。验收身份必须在服务端绑定原机、额度、到期和仅首轮恢复；撤下临时变量后用同一清单发布日常版并回查。
- 远端浏览器完成和本机收到图片是两件事。先以 1 MiB 固定载荷预检回传，正式验收时分块发送并保活管理连接。用受控阶段事件核实缺失步骤，未收到附件时不能标记图片齐全，不为补图再次开机。
