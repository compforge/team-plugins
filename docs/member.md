# Member 如何持续工作

在 [patch-review](../examples/patch-review/PLAYBOOK.md) 中，开发者发布补丁后可以结束本轮工作。评审者稍后发出修改意见，原开发者又能带着之前的上下文继续。这里需要同时解决两个问题。谁应该接手这条意见？如果成员正忙或已经休息，何时把工作交给它？

[Board 的路由规则](board.md#消息路由)确定收件人。每个收件人的 Controller 逐条投递，Backend 安排实际处理时机。

## Role 与 Member

Role 描述岗位职责、订阅和执行设置。Member 是承担岗位的具体成员。一个角色可以暂时无人，也可以由多人并行承担。`read_members` 中的 `roles[].assigned` 为 0 表示岗位空缺，此时没有对应的成员状态。

[Member](../core/src/runtime/member.ts) 将稳定身份、岗位要求和实际状态分开。

| 部分 | 含义 | 示例 |
| --- | --- | --- |
| `metadata` | 名称、Board 内地址和 Main Session 内的完整身份 | `api`、`developer@api`、`patch-review/developer/api` |
| `spec` | 指向所属角色，具名成员共用角色配置 | `patch-review/developer` |
| `status` | Controller 维护的实时状态 | 阶段、待投递数、状态条件、活动和故障 |

当名字与角色相同时，地址简写为 `developer`。Leader 的本地地址固定为 `main`，完整身份为 `patch-review/leader/main`。换一段主会话，即使名称相同，成员和工作记录也相互独立。

## 独立上下文与生命周期

成员共享交付目标，各自保留推理和工具执行的上下文。第一次收到工作时，Backend 绑定角色指引、工具和会话。需要他人使用的证据由成员主动发布到 Board。返回给 Leader 的本轮结果不会自动成为共享消息。

给同一成员追加任务会延续其身份。可并行的独立工作可以分给 `developer@api` 和 `developer@ui`。即使两者配置了同一个模型，也各有队列和 Client。空闲表示眼下没有工作，成员仍在名册中。底层进程退出后，Backend 仍有机会[恢复成员会话](harness.md#会话恢复)。

```mermaid
stateDiagram-v2
  [*] --> queued: 首次分配
  queued --> running: Backend 报告忙碌
  running --> running: 继续接收输入或报告活动
  running --> queued: Backend 已空闲且仍有待投递消息
  running --> idle: Backend 已空闲且投递队列为空
  idle --> queued: 收件或订阅命中
  running --> faulted: 无法确认执行已停止
```

这张图描述普通成员在一次 BoardBinding 内的调度状态。重新打开 Board 时，已加入且仍符合当前定义和容量的成员从空闲开始。

## Member Controller

每个 [Controller](../core/src/runtime/controller.ts) 维护一位成员的 FIFO、Client 和状态。Backend 可以跨多条消息持续忙碌，原生会话和轮次由插件管理。

### Source 与 Queue

[MessageSource](../core/src/runtime/source.ts) 保存路由后的消息快照和触发原因，严格按入队顺序追加。时间戳相同或时钟回拨都不会改变顺序。共享消息的 `postId` 可以对应多个收件人，每次投递都有独立的 `deliveryId`。读取 Board 不改变队列。内部通知也经队列交付。

### Reconcile

Controller 只看队首。直接消息有非空 `task` 且命中插件报告的当前任务时调用 `client.steer`。其余输入，包括仅因订阅命中的消息，调用 `client.run`。Client 确认接收或报告投递失败后立即处理下一条。不同成员独立推进。

例如开发者正在处理 `csv`，依次收到同任务直接纠正、另一个任务和订阅消息。Controller 依次调用 `steer`、`run`、`run`，无需等待开发者结束工作。插件负责原生补充输入、排队和明确拒绝后的处理。见 [Client 契约](harness.md#client-契约)。

### Heartbeat

每次打开 Board 启动一个计时器，每 30 秒检查一次。检查本身不调用模型。提醒间隔为 10 分钟。

- 普通成员持续忙碌时，长时间未报告进展才需要提醒。通过 `kind: "progress"` 报告进度。读取 Board、连接保活不会推迟提醒。
- 同一个待发提醒会合并。收到进展或成员空闲会清理待发提醒，延迟送达后重新计时。Codex 和 ACP 借下一次 Teamwork 工具响应带回提醒，DSH 可在下一步前交付。
- 有成员正在工作或排队时，Main 长时间没有检查团队会收到复查提醒。查看成员、目标或列举和搜索消息算复查。普通聊天和等待不算。只有未完成目标时不会触发提醒。

空闲或故障成员不会被计时器启动。事件 `member.reminder` 只能证明已产生提醒。

### Loop Guard

[Loop Guard](../core/src/runtime/loop-guard.ts) 沿消息继续触发的直接投递和订阅路径追踪发送者、主题与收件人。同一条边第 3 次出现时提醒 Leader，第 5 次出现或路径达到 20 跳时停止相应唤醒。补充输入继承原路径，取每条边的最大重复数和路径最大深度，避免把并行请求累加为循环。

原消息仍可读取，其他收件人和独立任务继续。Leader 核对被拦截的消息和已产生的效果后，可以显式发起新工作。

## 状态与失败处理

| 字段 | 赋值来源与含义 |
| --- | --- |
| `phase` | 优先级为 `faulted`、`running`、`queued`、`idle`。故障阻断投递，忙闲来自插件，待投递来自 Controller |
| `harness`、`harnessType` | 成员绑定时记录实际选用的名称和产品类型 |
| `backend`、`model` | 插件报告的执行后端和实际可得的模型 ID，解除绑定后清除 |
| `busySince` | 本次持续忙碌的起点。接收更多工作保留起点，空闲或故障时清空 |
| `pending` | 尚未完成投递的队列长度，含等待接收确认的队首。Backend 私有积压不计入 |
| `conditions` | 每项含 `type`、`status`、`reason`、`lastTransitionTime`。只有状态值变化才更新时间 |
| `activity` | 插件报告的最近活动，含 `kind`、可选 `name`、`startedAt`。连续相同活动保留起点，空闲或故障时清除 |
| `joinedAt` | Main 打开 Board 或普通成员首次绑定、首次投递成功中先发生的时间 |
| `lastDeliveryAt` | Client 最近一次确认接收输入的时间 |
| `lastActivityAt` | 插件最近一次报告模型、工具、等待或其他活动的时间。同类活动每 5 秒至多记录一个样本，内存状态实时更新 |
| `lastProgressAt` | 该成员最近一次发布共享进展的时间 |
| `lastReminderAt` | Controller 最近一次产生提醒的时间，实际送达可能更晚 |
| `fault` | 仅向 Leader 提供故障 ID、原因和发现时间 |

`Ready` 表示 Controller 是否允许投递，忙碌时仍可为 `True`。阻断后为 `False`。`Responsive` 在空闲和刚开始忙碌时为 `Unknown`，有活动时为 `True`。忙碌期间持续 10 分钟没有新活动，下一次检查将它改为 `Unknown`。已确认断连时为 `False`。单凭沉默不会重放消息或阻断成员。

普通失败会通知 Leader，失败的输入不自动重试。若已确认执行停止，后续工作可以继续。若 Backend 报告 `ExecutionUnconfirmed`，Controller 在本次绑定内阻断该成员。Leader 应检查 `members[].fault`，确认旧执行已停止并核对文件、消息和外部副作用，再安排重叠工作。其他成员可以继续。

## MemberManager

[MemberManager](../core/src/runtime/manager.ts) 在一个 Main Session 内按完整身份索引角色和 Controller。同文件中的 Roster 管理一个团队的本地地址、订阅、名额和提醒。各团队可以使用相同的岗位名称。关闭绑定时，Roster 取消执行并从目录移除相应 Controller。

## Leader 也是 Member

每块 Board 的 `main` 有独立的 Controller，接收直接消息、订阅消息和内部通知。所有团队的 Leader Controller 通过同一个 [MainClient](harness.md#mainclient-与宿主通知) 串行向主会话投递。用户对话由宿主驱动。Leader 调用 `wait_updates` 等待所有团队的进展，等待期间各成员仍可独立运行和投递通知。

团队忙闲只统计委派工作。这样投递“团队已空闲”的通知不会再次触发空闲通知。Leader 要结合目标、成员结果和 Board 上的证据决定交付、补派、亲自补位或请求用户决策。
