# 工作台与抢机接口

| 入口 | 前置条件与输入 | 输出与状态 |
| --- | --- | --- |
| [POST /api/hunt 和 /api/hunt/batch](src/routes/automation.ts) | 登录、危险操作验证。单条或批量 items 每项的 targetCount 或 target_count 为 1–20 整数，默认 1 | 同账号同配置可重复，返回 task 或 created 数组。批量错误按索引隔离 |
| [GET /api/hunt 和 /api/hunt/:id](src/routes/automation.ts) | 登录 | tasks 或 task 保留原字段，新增 targetCount、succeededCount、createdInstanceIds（每项含 id、displayName）、bootVolumeGb、vpu。instanceId 指向最新实例，status 与 state 相同 |
| [POST /api/hunt/:id/clone](src/routes/automation.ts) | 同创建权限，可选 targetCount、displayName、startImmediately | 201 返回 task，默认抢 1 台，false 时暂停。完整复制原配置（含 cloudInit/sshPublicKey/vpu/ads）与尝试上限，清空进度与锁；若原任务已过期自动按原有效期（或默认 7 天）续期，覆写 displayName 时同步更新任务名称 |
| [REST v1 抢机任务](src/apiv1/handlers.ts) 和 [MCP 抢机工具](src/mcp/catalog.ts) | 沿用账号范围、读写权限。POST /api/v1/hunt、POST /api/v1/hunt/:id/clone 与 cfoci_create_hunt_task 接受两种目标字段名 | GET /api/v1/hunt、GET /api/v1/hunt/:id 及工具返回的进度字段同时提供 camelCase 和 snake_case，保留原响应结构 |
| [Cron 和手动 run](src/services/huntsvc.ts) | 运行中、未达标、到期可执行且成功取得租约。未到期或被占用时手动执行返回 409 | 每轮至多开一台，同账号同名依次使用原名、-2、-3。LaunchUncertain 期间复用同一 opc-retry-token，明确失败后轮换新令牌防 24h 过期冲突。每次成功写审计并通知，未达标保持 running，至少 60 秒后才允许下一轮 |
| [POST /api/accounts/:id/security-lists/:listId/rules](src/routes/network.ts) | region、ingressRule 或 preset="allow_all_in"。预检用 dry_run=true，提交用 confirm=true 和预检返回的 expectedEtag（或 If-Match） | 追加保留原规则，重复全通返回 unchanged=true。版本冲突 409 后重新预检。完整替换 PUT 仅更新显式提供的方向；GET/PUT/POST/DELETE 均返回 rulesVersion |
| [GET /api/workspace/summary](src/routes/workspace.ts) | 登录，只读，可选 ?refresh=true 跳过 60 秒缓存，按账号和区域批量读取 | accounts 与 instances 平铺数组，按 accountId 关联。监控查询成功但无流量记为 0，查询失败或未知统计为 null；单账号异常保留本地实例和错误提示 |

## [防火墙全通预设](src/routes/securityRules.ts)

可将以下对象作为 `ingressRule`，或直接传 `preset: "allow_all_in"`。前端展示共享影响及高危确认，撤回倒计时结束后再发实际追加请求。禁止在冲突后自动覆盖。

```json
{ "source": "0.0.0.0/0", "sourceType": "CIDR_BLOCK", "protocol": "all", "isStateless": false }
```

## [工作台字段口径](src/routes/workspace.ts)

- accounts 沿用账号 DTO。name 为 alias，color 为调色板索引。permScore 是通过项占全部检查项的百分数，未检查为 null。activeHuntCount 只统计 running。
- remainingArmOcpu、remainingArmMemGb、remainingAmdMicro、remainingFreeDiskGb 按主区域计算，分别取服务限额与 2 核、12 GB、2 台、200 GB 的较小值，再扣已用量。A1 为整月持续运行估算。quotaEstimated 表示限额查询不完整。creatableSummary 用于展示，排序直接用数值字段。idleVolumeGb 和 idleVolumeCount 统计各区未挂载且可用的引导卷与块卷。
- instances 使用 v2 同步的未终止实例，保留账号归属、IP、区域、规格、备注和同步时间。新增 memoryInGBs、vpu、createdAt 等别名。账号和实例的 monthlyEgressGb 以 UTC 自然月汇总 VNIC 出站，单位 GiB，属于监控估算。账号 monthlyEgressLimitGb 为 10240。
- openPorts 为全部关联列表的目的端口字符串数组，示例为 443、8000-8100、all。搜索时同时匹配范围和 all。openPortsKnown=false 表示列表数据不完整。securityListId 与 securityListName 指向子网的第一张列表，securityListIds 保留全部关联。sharedSubnetInstanceCount 计入当前实例，按同账号同区域同子网去重。
- 区域资源缓存 60 秒。单区域 3.5 秒超时，单请求至多 40 次 OCI 子请求。账号 status=error 时展示 lastError，可能复用五分钟内的旧值。resourcesAt 为主区域资源时间。安全列表写入时始终重新读取最新版本。
