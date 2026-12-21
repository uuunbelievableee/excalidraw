# 恢复确认异常：最小离线修复

范围：仅现有 OpenLabs runtime、实验控制器的恢复确认记录及定向测试；没有新增控制器、调整业务架构、请求 OpenLabs 或修改部署。原有单次启动、单次 STOP、固定身份和独立看门狗不变。

## 已确认的问题

1. `openlabs_runtime.OpenLabs._call` 将 HTTPError 变成无状态码的 RuntimeError，将 TLS、超时、DNS 等传输异常统一为 network_retries_exhausted。
2. `start_existing` 在恢复后的 GET 确认抛异常时没有持久化分段记录；上层 `_run_automatic_setup` 再统一包装为 sandbox_start_failed。
3. 上轮临时执行命令未接入控制器结果文件，且异常记录白名单遗漏上述底层原因，最终只留下 RuntimeError 类型。已把现有临时执行命令接到同一恢复函数的 state_dir 记录，不执行、不另建控制器。

这是可由源码和离线测试确认的记录缺陷。上轮真实请求的原始错误未被保留，无法据现存证据断定具体 HTTP 状态、网络错误或远端状态；不将诊断改进宣称为远端故障修复。

## 修复及触发条件

- 保留 RuntimeError 兼容性，补充安全异常类型：HTTP 状态码及 TLS/timeout/DNS/connection/network 分类，不记录 URL、响应正文、请求头、Token 或 Cookie。
- 在既有 controller-result.json 中持久化 resume_preflight / resume_confirmation、原因码、HTTP 状态（如存在）及上一次脱敏状态；上层不再覆盖具体阶段。
- 不能恢复的初始状态：sandbox_state_not_resumable；恢复后进入非允许状态：resume_failed；60 秒上限内未确认启动：resume_not_confirmed。
- HTTP 错误、既有有限 GET 网络重试耗尽、身份不符、JSON 错误及未知异常分别记录，未知消息不写日志。恢复 POST 响应不明仍只用 GET 对账，不重放 POST，不增加重试次数。
- 现有看门狗归档已包含 controller 结果；回归验证即使运行目录被删除，原因仍保留在归档中。

## 定向测试

10 项通过（2.366 秒），仅模拟调用：

- 7 项新增：HTTP 状态与单次写、TLS 三次 GET 上限、确认失败原因持久化及清理后归档、身份不符零写、启动响应不明后 GET 成功且不重放、异常状态与超时区分、未知敏感消息过滤及上层阶段保留。
- 3 项既有：自动启动/签发衔接、实验超时单次 STOP 与 GET、人工停机复用同一路径。
- 修改文件 git diff --check 通过。没有重复生产构建或无关测试。

## 结论

具备使用原控制器进行一次有界、可定位原因的恢复/探针复验的离线条件；不代表远端问题已经解决或官方预览访问控制已通过。按本轮 10 分钟边界停止排查，不启动实验，不自动申请或消耗新的预算。继续真实复验由用户决定。
