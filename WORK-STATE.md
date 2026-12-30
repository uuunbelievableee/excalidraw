# L1 工作快照

2026-12-30 22:25 +08:00。分支 learn/l1-redo-20261229，正式运行代码 fc23f1cb，后续提交仅归档。用 git rev-parse --short HEAD 核对记录检查点。正式白板 https://ai-builder-l1-redo-20261229.vercel.app 可独立使用。默认域和独立项目 production target 匹配，日常包 412 项，只保留四项 Production 敏感变量。旧部署未动。

- 已用完三次常规授权，均已停机，禁止重发。首轮、上线前、正式轮同机 GET 双查 stopped，分别 178、189、127 秒，当日累计 494 秒。正式轮 /private/tmp/l1-review-y6rl0979 有 guard.lock、start.pending、result.json、worker.closed、assessment.removed、daily.promoted。临时权限、浏览器和项目验收变量已撤，原验收部署直接访问 401。无需等待自然过期，条件专项 100 分钟未用。
- 正式证据 .l1-evidence/2026-12-30T140621Z-b5ai3bl1/index.html 和 capture/。同目录 AI-Builder-L1-delivery.zip 为不含访问口令的交付包。九项通过，首键 17.401、终端 20.430、Python 22.351 秒。真实刷新后文件、复跑、元素几何、脱敏导出、Ctrl+C 通过。云端新浏览器直连，未实际关机。先前控制连接丢图，现已通过分块、心跳和 1 MiB 预检解决。52 Node、53 Python、ESLint、离线 Chrome 授权及撤销通过。
- 日常版为相同源码清单，撤销限时授权后重新发布。首页与版本 200、匿名及错码 401、跨源 403、服务端文件 404。独立评审口令按本机用户权限私存，未对外发放。其他用户不得获得管理凭证。
- 公开 GitHub fork 的指定分支已推送，正式标签 l1-redo-v1.0.0 已解引用核对 fc23f1cb。归档文档提交用 git rev-parse HEAD 核对。课程子域申请、DNS 和发信按学员要求暂缓。未找到核实的提交渠道。保留学员亲验、真实关机和自然过期、判闲的实测空项。下一步只在取得明确课程入口后核对地址要求并提交材料，口令单独私下交付。无需再部署或开机。
