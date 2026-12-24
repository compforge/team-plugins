# Member 如何持续工作

在 [patch-review](../examples/patch-review/PLAYBOOK.md) 中，开发者发布补丁后可以结束本轮工作。评审者稍后发出修改意见，原开发者又能带着之前的上下文继续。这里需要同时解决两个问题。谁应该接手这条意见？如果成员正忙或已经休息，何时把工作交给它？

[Board 的路由规则](board.md#消息路由)确定收件人。每个收件人的 Controller 决定交付时机。

## Role 与 Member

Role 描述岗位职责、订阅和执行设置。Member 是承担岗位的具体成员。一个角色可以暂时无人，也可以由多人并行承担。`read_members` 中的 `roles[].assigned` 为 0 表示岗位空缺，此时没有对应的成员状态。

[Member](../core/src/runtime/member.ts) 将稳定身份、岗位要求和实际状态分开。

| 部分 | 含义 | 示例 |
| --- | --- | --- |
| `metadata` | 名称、Board 内地址和 Main Session 内的完整身份 | `api`、`developer@api`、`patch-review/developer/api` |
| `spec` | 指向所属角色，具名成员共用角色配置 | `patch-review/developer` |
| `status` | Controller 维护的实时状态 | 执行阶段、待处理数量、当前批次和故障 |

当名字与角色相同时，地址简写为 `developer`。Leader 的本地地址固定为 `main`，完整身份为 `patch-review/leader/main`。换一段主会话，即使名称相同，成员和工作记录也相互独立。

## 独立上下文与生命周期

成员共享交付目标，各自保留推理和工具执行的上下文。第一次收到工作时，Backend 绑定角色指引、工具和会话。需要他人使用的证据由成员主动发布到 Board。返回给 Leader 的本轮结果不会自动成为共享消息。

给同一成员追加任务会延续其身份。可并行的独立工作可以分给 `developer@api` 和 `developer@ui`。即使两者配置了同一个模型，也各有队列和 Client。空闲表示眼下没有工作，成员仍在名册中。底层进程退出后，Backend 仍有机会[恢复成员会话](harness.md#会话恢复)。

```mermaid
stateDiagram-v2
  [*] --> queued: 首次分配
  queued --> running: 取出一批输入
  running --> running: 当前轮接收补充输入
  running --> queued: 本轮结束且仍有待处理工作
  running --> idle: 本轮结束且队列为空
  idle --> queued: 收件或订阅命中
  running --> faulted: 无法确认执行已停止
```

这张图描述普通成员在一次 BoardBinding 内的调度状态。重新打开 Board 时，已加入且仍符合当前定义和容量的成员从空闲开始。

## Member Controller

Agent 结束一轮执行后无法自行感知新消息。[Controller](../core/src/runtime/controller.ts) 在成员两轮执行的间隙仍能接收输入。一个 Controller 只管理一个成员，同一成员最多有一个正在执行的批次。

### Source 与 Queue

[MessageSource](../core/src/runtime/source.ts) 将已经路由的消息快照和触发原因放入队列，每项获得独立的 queue ID。队列按 `createdAt` 排列，同一时间按到达顺序。内部通知也经由队列交付，不向 Board 追加消息。

Board 上的消息 ID 标识大家看到的同一条信息。它可以产生多个收件人的队列项。反过来，某位成员可以在一个批次里处理多条输入。读取 Board 不改变队列。

### Reconcile

新输入到达或执行结束时，Controller 重新检查当前状态。空闲成员一次取出待处理输入，生成 batch ID，调用 `Client.run`。已有执行时，Controller 按队列顺序判断每项输入能否交给当前轮。

| 新输入与当前执行的关系 | 调度决定 |
| --- | --- |
| 已收到批次，直接收件，`task` 命中当前批次，Client 支持 `steer` | 尝试补充到当前轮 |
| 仅订阅命中、任务不同、缺少任务标识，或尚未确认收到当前批次 | 留到后续批次 |
| 后端没有 `steer` 能力，或明确拒绝本次补充 | 保留输入，等待下一次 `run` |
| 无法确定本次补充是否送达 | 通知 Leader 核对，移出待投递队列以免重复执行 |

例如开发者正在处理 `task: "csv"`，评审者直接回复该任务中的问题，回复继承原任务标识，可以进入当前轮。同一时刻仅通过 watch 到达的另一条反馈排队等待。一个批次可以包含多个任务。

Controller 等待每次 `steer` 的决定。某个任务的直接消息已经排到下一轮时，同任务后续直接消息不能越过它。其他正在执行的任务仍可接收补充。即使 `run` 先结束，也要等未决的 `steer` 返回后才能复用 Client。见 [Client 契约](harness.md#client-契约)。

### Heartbeat

每次打开 Board 启动一个计时器，每 30 秒检查一次。检查本身不调用模型。提醒间隔为 10 分钟。

- 普通成员收到批次后，长时间未报告进展才需要提醒。通过 `kind: "progress"` 报告进度。读取 Board、连接保活不会推迟提醒。
- 同一个待发提醒会合并。收到进展或本轮结束会清理待发提醒，延迟送达后重新计时。Codex 和 ACP 借下一次 Teamwork 工具响应带回提醒，DSH 可在下一步前交付。
- 有成员正在工作或排队时，Main 长时间没有检查团队会收到复查提醒。查看成员、目标或列举和搜索消息算复查。普通聊天和等待不算。只有未完成目标时不会触发提醒。

空闲或故障成员不会被计时器启动。事件 `member.heartbeat` 只能证明已产生提醒。

### Loop Guard

[Loop Guard](../core/src/runtime/loop-guard.ts) 沿一批输入继续触发的直接投递和订阅路径追踪发送者、主题与收件人。同一条边第 3 次出现时提醒 Leader，第 5 次出现或路径达到 20 跳时停止相应唤醒。合并输入取每条边的最大重复数和路径最大深度，避免把并行请求累加为循环。

原消息仍可读取，其他收件人和独立任务继续。Leader 核对被拦截的消息和已产生的效果后，可以显式发起新工作。

## 状态与失败处理

`read_members` 中的 `phase` 按 `faulted`、`running`、`queued`、`idle` 的优先级计算。`running` 时 `pending` 仍可大于零。`current.phase` 从 `dispatched` 变为 `working` 表示 Backend 已确认收到批次。首次分配会先占名额，实际加入后才有 `joinedAt`。

普通失败会通知 Leader，失败批次不重试。若已确认执行停止，后续工作可以继续。若 Backend 报告 `ExecutionUnconfirmed`，Controller 在本次绑定内阻断该成员。Leader 应检查 `members[].fault`，确认旧执行已停止并核对文件、消息和外部副作用，再安排重叠工作。其他成员可以继续。

## MemberManager

[MemberManager](../core/src/runtime/manager.ts) 在一个 Main Session 内按完整身份索引角色和 Controller。同文件中的 Roster 管理一个团队的本地地址、订阅、名额和提醒。各团队可以使用相同的岗位名称。关闭绑定时，Roster 取消执行并从目录移除相应 Controller。

## Leader 也是 Member

每块 Board 的 `main` 有独立的 Controller，接收直接消息、订阅消息和内部通知。所有团队的 Leader Controller 通过同一个 [MainClient](harness.md#mainclient-与宿主通知) 串行向主会话投递。用户对话由宿主驱动。Leader 调用 `wait_updates` 等待所有团队的进展，等待期间各成员仍可独立运行和投递通知。

团队忙闲只统计委派工作。这样投递“团队已空闲”的通知不会再次触发空闲通知。Leader 要结合目标、成员结果和 Board 上的证据决定交付、补派、亲自补位或请求用户决策。
