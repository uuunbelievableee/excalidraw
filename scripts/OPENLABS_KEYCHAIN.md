# 本机实验凭证

用户已授权使用 macOS Keychain。共享实现为 `openlabs_credentials.py`，通过系统 Security.framework 调用；不使用带密码参数的 `security -w`，不调整 ACL、不关闭审批、不购买服务。

## 实际接线

- 原控制器的普通及 online-preview-watchdog 入口均优先读取固定沙箱的 Lab Token。缺少条目时才隐藏输入一次并保存；锁定、拒绝、损坏则安全退出，不反复追问或静默切换来源。缓存密码权限检查也在计时前执行。
- 独立 worker 不读取 Keychain、不弹窗；仍接收原匿名管道中的 Token，预算、固定身份、单次 STOP 与 GET 确认未改。
- `openlabs_pinned_admin.py status|stop` 同样复用已保存 Token，且不要求读取无关的编辑器密码。`copy-code-server-password` 命中已验证缓存时无需启动沙箱；缺少缓存仅在已有授权运行时读取原配置并验证 SHA/权限，保存到 Keychain，不安装、不轮换密码。
- `copy_application_access_key`、`copy_gateway_access_password` 使用精确白板来源隔离条目。内部代理密码用固定身份 + 当前 runId 隔离，当前实验配方按需存入、复制并在收尾删除该轮条目。Mock、其他分支或旧 run 的密码不会自动替代。
- 人工登录只在对应页面已确认后触发复制。复制通过 stdin，核验剪贴板后发送系统通知；先网关、后 code-server，不提前覆盖。浏览器取证不保存秘密或包含秘密的 HAR。

## 首次保存及使用

仅第一次需要本人在可见 macOS Terminal 输入 Lab Token；此命令不访问 OpenLabs、不开始实验计时：

```bash
python3 scripts/openlabs_credentials.py store lab-token
```

之后控制器与状态/停机脚本会按需取用；下次无需为这些脚本分别输入 Token。系统若要求解锁或审批，请手动完成；代码不代填系统密码、不修改信任范围。

复制本课程 Preview 的现有访问密钥（默认 scope 为该分支的精确 canonical Origin）：

```bash
python3 scripts/openlabs_credentials.py copy board-access-key
```

复制已缓存的固定沙箱 code-server 密码：

```bash
python3 scripts/openlabs_pinned_admin.py copy-code-server-password
```

代码只打印状态，不提供输出密钥值的 `get` 命令。不要将秘密写到命令行参数或聊天；显式 `store` 更新 Keychain 本地副本，不会更改 Vercel、OpenLabs 或远端密码。

## 既有本地 HTTPS 配置

受控配置可设置以下非敏感字段，让现有加载函数仅在内存中补齐已保存的本地白板与静态网关凭证：

```dotenv
OPENLABS_CREDENTIAL_STORE=keychain
VSCODE_SESSION_ORIGIN=https://your-existing-local-board-origin
```

条目缺少且旧 0600 配置提供已有凭证时，验证后迁移保存；两处值不同则报 `keychain_configuration_mismatch`，不擅自轮换。旧配置文件不会自动整体重写，其他现有 TLS/控制配置保留。禁止把旧配置或运行时秘密提交 Git。

## 当前实际状态和验证边界

当前课程 Preview 访问密钥已成功迁移，验证回读后删除原 `/private/tmp` 明文副本。Lab Token 已按上一轮要求从 Vercel 删除、实验进程内存清空，不能从旧运行恢复；尚未首次导入 Keychain。code-server 与网关条目将在下一次获准的真实读取/生成后保存，不为填缓存而启动沙箱，不假称四种当前均已缓存。

14 项共享模块/接线测试 + 2 项 pinned-admin 测试，以及原控制器 39 项回归通过。真实 macOS Keychain 的自建无敏感测试项 create/read/update/delete 通过并已删除，当前真实白板密钥迁移通过。所有云端状态引用上轮已归档 stopped GET，本阶段没有新增云端操作。

当前临时线上配方已接入共享模块，但已结束目录里的 finish.request 和旧截止不能直接复用。后续必须按现有控制器为新授权实验生成新运行状态；不并行启动旧入口或新增控制器。
