# Member 如何按需参与协作

在 [patch-review](../examples/patch-review/PLAYBOOK.md) 中，开发者发布补丁后可以结束本轮工作。评审者稍后发出修改意见，原开发者又能带着之前的上下文继续。这里需要同时解决两个问题。谁应该接手这条意见？如果成员正忙或已经休息，何时把工作交给它？

[Board 的路由规则](board.md#消息路由)确定收件人。每位成员的 Member Controller 逐条投递，Backend 安排实际处理时机。[Board Controller](board.md#board-controller) 观察整个团队的协作，通过成员状态补充证据，需要成员介入时发送系统消息。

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

每个 [Member Controller](../core/src/runtime/controllers/member/index.ts) 维护一位成员的 FIFO、Client 和状态。Backend 可以跨多条消息持续忙碌，原生会话和轮次由插件管理。

### Source 与 Queue

[MessageSource](../core/src/runtime/controllers/source.ts) 保存路由后的消息快照和触发原因，严格按入队顺序追加。时间戳相同或时钟回拨都不会改变顺序。共享消息的 `postId` 可以对应多个收件人，每次投递都有独立的 `deliveryId`。读取 Board 不改变队列。内部通知也经队列交付。

### Reconcile

Controller 只看队首。直接消息有非空 `task` 且命中插件报告的当前任务时调用 `client.steer`。其余输入，包括仅因订阅命中的消息，调用 `client.run`。Client 确认接收或报告投递失败后立即处理下一条。不同成员独立推进。

例如开发者正在处理 `csv`，依次收到同任务直接纠正、另一个任务和订阅消息。Controller 依次调用 `steer`、`run`、`run`，无需等待开发者结束工作。插件负责原生补充输入、排队和明确拒绝后的处理。见 [Client 契约](harness.md#client-契约)。

## 状态与失败处理

| 字段 | 赋值来源与含义 |
| --- | --- |
| `phase` | 优先级为 `faulted`、`running`、`queued`、`idle`。故障阻断投递，忙闲来自插件，待投递来自 Controller |
| `harness`、`harnessType` | 成员绑定时记录实际选用的名称和产品类型 |
| `backend`、`model` | 插件报告的执行后端和实际可得的模型 ID，解除绑定后清除 |
| `busySince` | 本次持续忙碌的起点。接收更多工作保留起点，空闲或故障时清空 |
| `pending` | 尚未完成投递的队列长度，含等待接收确认的队首。Backend 私有积压不计入 |
| `conditions` | 按 `type` 覆盖当前值，每项含 `status`、`reason`、`lastTransitionTime`。只有状态值变化才更新 `lastTransitionTime`。探测结果另含 `lastProbeTime` 和可选的 `message` |
| `activity` | 插件报告的最近活动，含 `kind`、可选 `name`、`startedAt`。连续相同活动保留起点，空闲或故障时清除 |
| `joinedAt` | Main 打开 Board 或普通成员首次绑定、首次投递成功中先发生的时间 |
| `lastDeliveryAt` | Client 最近一次确认接收输入的时间 |
| `lastActivityAt` | 插件最近一次报告模型、工具、等待或其他活动的时间。同类活动每 5 秒至多记录一个样本，内存状态实时更新 |
| `progress` | Member Controller 从成员最近一次进展汇报生成的[快照](#工作进展) |
| `lastReminderAt` | Controller 最近一次产生提醒的时间，实际送达可能更晚 |
| `fault` | 仅向 Leader 提供故障 ID、原因和发现时间 |

`Ready` 表示 Controller 是否允许投递，忙碌时仍可为 `True`。阻断后为 `False`。`Responsive` 在空闲和刚开始忙碌时为 `Unknown`，有活动时为 `True`。忙碌期间持续 10 分钟没有新活动，下一次检查将它改为 `Unknown`。已确认断连时为 `False`。单凭沉默不会重放消息或阻断成员。

普通失败会通知 Leader，失败的输入不自动重试。若已确认执行停止，后续工作可以继续。若 Backend 报告 `ExecutionUnconfirmed`，Controller 在本次绑定内阻断该成员。Leader 应检查 `members[].fault`，确认旧执行已停止并核对文件、消息和外部副作用，再安排重叠工作。其他成员可以继续。

### 工作进展

`read_members` 返回每位成员最近一次主动汇报的 `progress`。其中 `task` 关联团队任务，可选的 `where` 表示工作位置或资源，`content` 说明具体工作和进展。正文超过 120 个 Unicode 码点时截断并加省略号，用 `read_messages({ids: [progress.messageId]})` 读取原文。

`reportedAt` 取自原帖的发布时间。新的汇报整体替换旧快照，省略 `where` 会清空上次的位置。成员空闲、切换任务、更换后端会话或恢复 Board 后保留最后一次汇报。移除成员后，同名新成员从空快照开始，原帖仍可查阅。

结合 `phase`、任务分派和汇报时间判断当前情况。汇报可能过时，不能单凭位置认定成员占用某项资源。工具活动和健康探测都不会更新工作进展。

### Probe

Member Controller 根据成员状态决定何时检查、调用哪个 [Probe](harness.md#probe)、等多久，以及将结果写入哪个 Condition。Backend 通过 `kind` 声明支持的检查。仅注册能力不会触发执行，也不会自动增加 Condition。

[MemberProbes](../core/src/runtime/controllers/member/probe.ts) 在已有 Client 上按 `kind` 执行一次检查。同一成员、同一 kind 的重复请求在检查期间跳过，不同 kind 可并行。超时发出取消信号，报告 `Unknown/ProbeTimeout`。异常返回 `Unknown/ProbeFailed`。取消后丢弃迟到结果。更换或释放绑定、发生阻断故障时取消全部在途检查并清除旧结果，关闭 Board 时也取消在途检查。

首个探测种类是 `health`，由 [Member Controller](../core/src/runtime/controllers/member/index.ts) 将结果写入 `Healthy`。

1. [SilenceController](board.md#silencecontroller) 标记 `Silent=True`。成员仍在运行且 Client 支持 `health` 时，立即检查一次，超时为 5 秒。
2. 复用 BoardManager 的 30 秒时钟。持续沉默且距上次完成至少 60 秒时，再发起一次检查。
3. 恢复活动或转为空闲时，取消在途的 `health` 检查，清除 `Silent` 和 `Healthy`。其他种类的结果按各自的规则保留。

探测不调用 `run` 或 `steer`，不更新活动、进展或忙闲状态。工具执行期间可能同时出现 `Silent=True`、`Responsive=Unknown` 和 `Healthy=True`。这表示暂时没有活动记录，后端仍能响应检查，任务是否取得进展还需核实。

## MemberManager

[MemberManager](../core/src/runtime/manager.ts) 在一个 Main Session 内按完整身份索引角色和 Controller。同文件中的 Roster 管理一个团队的本地地址、订阅和名额。各团队可以使用相同的岗位名称。Leader [移除成员](board.md#移除成员) 时，Roster 只撤销该成员的绑定，迟到的执行结果不能影响同名新成员。关闭绑定时，Roster 取消执行并从目录移除相应 Controller。

## Leader 也是 Member

Leader 以 `main` 的身份参与团队，和其他成员一样，可以直接收件、订阅主题、接收系统消息。例如在 [patch-review](../examples/patch-review/PLAYBOOK.md) 中，开发者和评审者可以直接往来。Leader 订阅 `reviews.approved`，收到通过通知后验收。如果双方反复往来，Leader 也可能提前收到[循环提醒](board.md#loopcontroller)，判断是否需要裁决。

每块 Board 的 `main` 都有独立的 Member Controller。它们通过同一个 [MainClient](harness.md#mainclient-与宿主通知) 串行向主会话投递。Leader 可以用 `wait_updates` 等待各队进展。宿主决定何时启动主会话的下一轮，收到通知不保证立即开始处理。

团队忙闲只统计委派工作。这样投递“团队已空闲”的通知不会再次触发空闲通知。Leader 要结合目标、成员结果和 Board 上的证据决定交付、补派、亲自补位或请求用户决策。
