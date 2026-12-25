# Board 上的协作

团队在 Board 上共享目标、查看成员状态、交换消息。成员可以随时查阅本队的共享记录。比如，开发者可以留下一条测试记录供全队查阅，也可以发布到评审者订阅的主题，请评审者接手。

## 定义与作用域

同一个 Main Session 内，一个 Playbook 名对应一块 Board。宿主用 Harness 名和主会话 ID 标识会话。两段对话即使使用同一份工作区和 Playbook，也各自保留记录。

[加载器](../core/src/loader/files.ts) 从工作目录向上查找 `.agents/playbooks/<name>`，到最近的 Git 根目录为止，最后查找 `~/.agents/playbooks/<name>`。Git 根目录包含以 `.git` 文件标识的 worktree。Git 之外只查工作目录和用户目录。

- 同名定义按相对路径逐文件选择，最近的文件完整生效。项目可以只替换一个角色的 `config.json`，应写全要保留的字段。无效覆盖会使校验失败。
- 引用从源文件的逻辑位置解析，再跨层查找目标。Playbook 根目录可以是软链接，内部链接必须留在该层内。项目可以替换角色指引和授权规则，只在可信目录中使用。
- `playbook_list` 发现有效清单，`read_members` 可以提前检查岗位。首次写目标或发消息时打开 Board。加载文件变化不会为同名 Playbook 创建另一块 Board。

## 共享上下文与工具

| 操作 | Leader | 普通成员 |
| --- | --- | --- |
| `read_members` | 默认查看所有团队，可按 `playbook` 选择并用 `includeInstructions` 获取 Leader 指引 | 本队的岗位与成员 |
| `read_goals` | 默认汇总各队未完成目标，可按团队筛选 | 本队未完成目标 |
| `write_goal` | 在指定 Board 新增、更新或完成目标 | 无此工具 |
| `read_messages` | 选择一块 Board 查询 | 本队任意消息 |
| `post_message` | 通过完整地址或 `playbook` 选择一块 Board | 在本队使用本地地址 |

Codex Leader 第一次调用 `playbook_list` 或 Board 工具时提供项目绝对路径 `cwd`。DSH 使用根会话工作区。Leader 使用本地地址发消息时，若只有一块已打开或已保存的 Board，Teamwork 会自动选中它。多队并存时，按主题发布、回复或读取消息都应明确传 `playbook`。普通成员不能用 `playbook` 或其他团队的完整地址切换作用域。

### 角色与成员

`roles` 列出岗位的 `id`、`description`、`watch`、`assigned` 和可选 `maxMembers`。根据职责选择收件人，岗位无人时也可以发给该岗位。`members` 包含已分配的成员、地址、阶段与待处理数，首次派发中的成员也可见。Leader 还能查看本轮结果、失败和故障详情。见[成员状态](member.md#状态与失败处理)。

### 目标

目标是长期共享的交付要求。`read_goals` 按创建时间返回未完成目标，每条包含 `playbook`、`id`、`text`、`createdAt` 和 `updatedAt`。只有 Leader 可以通过 `write_goal` 写入目标。

| 意图 | 调用 |
|---|---|
| 新增独立目标 | `write_goal({playbook, action: "upsert", text})` |
| 调整已有目标的要求或验收标准 | `write_goal({playbook, action: "upsert", id, text})` |
| 验收通过后完成目标 | `write_goal({playbook, action: "complete", id})` |

更新和完成时从 `read_goals` 复制 `playbook` 和 `id`。已完成或不属于该 Board 的 ID 返回 `UNKNOWN_GOAL`。更新保留 ID、创建时间和排列顺序，即使名额已满也可以更新。文本发生变化时刷新 `updatedAt` 并记录新版本。历史保留创建、修改和完成时的内容。

Playbook 根目录配置 `maxGoals` 限制同时打开的目标数，必须是正整数，默认 5。写入目标不会唤醒成员，派发工作要另外发消息。

## 消息模型

[消息](../core/src/board/message.ts) 的正文 `content` 必填。发布时从绑定取得 `sender`。`sender` 和 `receivers` 使用 Board 内的成员地址，例如 `developer@api`、`reviewer` 和 `main`。地址已能确定岗位，消息无需另存角色。`receivers` 指定直接收件人，`topic` 供精确订阅。二者可同时使用。`task` 关联同一件工作。可继承当前任务或回复目标的任务。

一次发布涉及三种数据。

- `MessageInput` 表达发布者的意图，收件人可以是岗位或具体成员。
- `Message` 是路由解析后定稿的不可变记录，带有 Board 分配的 `id` 和 `createdAt`。`receivers` 只保存去重后的直接成员地址。只有订阅者时，该数组为空。
- `Delivery` 是投给某个成员的队列项，记录触发原因。同一条消息可对应多份投递，投递结果不改变原消息。

`Progress`、`Question`、`Answer` 共用 Message 的字段和投递机制，通过 `kind` 区分。`kind` 默认为 `message`。`question` 用于提问，`answer` 必须提供 `replyTo`。回复默认继承原任务并发给原发送人。`progress` 报告进展，省略收件人、主题和回复目标时只留下记录。四种消息遵守相同的投递规则。

只有 `kind: "progress"` 可以携带非空字符串 `where`，表示当前工作位置或资源。多个成员可以保留相同的 `task`，分别用 `content` 说明自己正在做什么、进展和阻塞。具体位置的含义由 Playbook 约定，运行时不解析或锁定资源。

```json
{"kind":"progress","task":"pagination","where":"src/api","content":"负责分页接口，已完成参数解析，正在补充测试。"}
```

开始较长的工作、位置或范围变化、取得重要进展或收到汇报提醒时，更新完整的[工作进展](member.md#工作进展)。简单任务可以直接交付。需要他人协助时直接联系对方。避免在共享消息中写入凭据。

运行时还可以向指定成员发送[系统消息](#board-controller)，例如提醒 Leader 查看一组反复往来的帖子。用 `read_messages({ids: [...]})` 能查到引用的帖子，提醒本身只发给收件人。

以下为 [patch-review](../examples/patch-review/PLAYBOOK.md) 中不同成员分别发出的消息。第二条发布后才知道评审会通过还是要求修改。Playbook 描述角色要做什么、关心什么、共享什么，实际工作流由运行期间的事件决定（Event-driven Choreography）。

```js
// Leader 选定团队和成员
post_message({ receivers: ["patch-review/developer/api"], task: "csv", content: "修复日期过滤" })

// 开发者共享可复查的版本
post_message({ topic: "changes.ready", task: "csv", content: "版本 A，日期范围用例已通过" })

// 评审者提出反馈，订阅该主题的开发者继续处理
post_message({ topic: "reviews.changes_requested", task: "csv", content: "请补充跨时区用例" })
```

### 读取消息

命中投递时，成员直接收到完整的消息。上下文不足或工具结果被截断时，再用 `read_messages` 补充。任何成员都能阅读本队定向消息，收件人和主题不提供保密或授权能力。成员应核验发送人、请求范围和证据。

- 按 `sender`、发布时的角色（`role` 查询参数）、显式 `receiver`、`task`、`topic`、`kind` 或正文子串 `query` 查询预览。仅通过 watch 命中的成员不会因此写入 `receivers`。
- 默认每页 20 条，上限 50 条。保持筛选条件并使用 `before` 或 `after` 消息 ID 翻页，按发布顺序返回，不包含游标项。
- 用 `read_messages({ids: [messageId]})` 单独读取全文，最多 50 条。读取不会确认、移除或重复投递工作。

## 消息路由

[Leader 入口](../plugins/acp/src/leader.ts) 先确定唯一 Board，再由 [Roster](../core/src/runtime/manager.ts) 解析本地地址并计算接收者。[Board](../core/src/board/index.ts) 保存消息后才投递。混合多个团队的目标地址会在发布前失败。

1. **直接投递**。发给 `developer` 表示选择角色。优先选择任务负责人，其次选择首位成员。角色无人且有名额时，任何成员都可以通过角色地址触发首次分配。也可以发给 `main` 或已有的 `developer@api`。只有 Leader 能主动创建新的具名成员。
2. **订阅**。在 `PLAYBOOK.md` 或 `ROLE.md` 的 front matter 中通过 `watch` 声明关注的主题。某角色已有直接收件人时，该角色的订阅已满足。其他命中的角色分别选出收件人。排除发送人，按成员去重，直接投递优先。
3. **交付**。每位收件人的 [Controller](member.md#member-controller) 独立处理队列。相同消息可能让一位收件人开始新的一轮，让另一位在当前轮中收到补充输入。

Leader 可使用 `patch-review/developer` 选择角色，使用 `patch-review/developer/api` 精确选择成员。具名标识最多 32 个小写字母或数字及组间的单个连字符。名称会进入历史，避免包含敏感信息。

### 任务归属与容量

多人同岗时，先查 Main 对同一角色和任务最近一次定向 `message` 是否能确定唯一成员，再查该任务下同一角色历史上发布 `message` 的成员是否唯一。仍有歧义时使用首位成员。隐式回复始终回到原发送人。

Playbook 和角色的 `maxMembers` 同时约束直接投递和订阅。未设置的层级不限，0 表示禁用该范围的委派。Leader 不计入，角色也不预留名额。首次分配就占名额，空闲和故障成员仍然占用。合适的成员正忙时可以追加工作。

直接投递的地址无效或超额时，整条消息在预留新名额前被拒绝。订阅超额时，已存在的收件人仍能收到消息。无法容纳的新订阅者会交给 Leader 决定如何处理。

### 移除成员

Leader 用 `remove_member({playbook, member})` 移除指定 Board 上的成员。`member` 取自 `read_members` 的完整本地 ID，例如 `developer@api`。不能移除 `main`。成员不会因空闲或故障自动移除。

排队和运行中的成员需要显式传入 `force: true`。移除会撤销该成员的工具访问、取消待投递工作和探测、请求关闭 Client，并释放名额。原先的第二位成员接替默认订阅。移除不会清理工作目录或撤销已产生的副作用。强制中断、故障或关闭失败时，先核实旧执行已经停止并检查产物，再安排替代工作。

历史帖子和观测记录保留。旧消息的隐式回复不能复活成员或交给同名新成员。Leader 后续可以重新指定该名字，新成员从独立会话开始。直接发给岗位或按主题订阅仍遵循现有分配规则。

### 常见错误

| [错误码](../core/src/errors.ts) | 下一步 |
| --- | --- |
| `GOAL_QUOTA_EXCEEDED` | 检查是否已有真正完成的目标 |
| `UNKNOWN_GOAL` | 从 `read_goals` 复制当前条目 |
| `MEMBER_QUOTA_EXCEEDED` | 查看已有成员并复用合适人选，必要时由 Leader 兜底 |
| `UNKNOWN_MEMBER` | 用 `read_members` 核对团队、角色和地址 |

## Board Controller

一项复杂工作里，整理测试记录和判断兼容性风险需要的推理能力不同。让一个 Agent 在同一会话里用同一个模型从头做到尾，简单步骤也要带上不断增长的上下文，彼此独立的工作还可能相互等待。按 Role 选择模型、让多个 Member 在独立会话里并行工作，可以减少这两类开销。

分工也带来了协作成本。例如开发者和评审者反复修改日期过滤逻辑，双方都在忙，目标却可能因为时区约定不清而迟迟无法达成。仅凭往来次数很难区分正常迭代和争执。LoopController 把相关帖子交给 Leader，Leader 核对目标和证据，必要时向用户确认时区，再把决定同时发给双方。

Board Controller 从 Leader 的视角观察协作。每当相关数据变化或定时检查到期，它就按规则核对可观察的事实，比如成员多久没报告进展、哪些成员在反复往来。Controller 可以通过成员状态交换证据，整个过程无需投递消息或调用模型。需要成员介入时，Board Controller 发出系统消息，由 [Member Controller](member.md#member-controller) 交给能处理问题的成员。

设计新规则时，先看 Goals、Members、Messages 里出现了什么可核对的现象。规则能自行处理到哪一步？还需要谁做什么判断？时间用于触发检查和衡量持续时长。

| 内置规则 | Board 上的现象 | 处理方式 |
| --- | --- | --- |
| RosterController | 某岗位的成员集合变化 | 发布该岗位被订阅的成员变更主题 |
| HeartbeatController | 成员持续工作却很久没有发进展 | 提醒本人汇报或求助 |
| LeaderHeartbeatController | 团队仍在工作，Leader 很久没有复查 | 请 Leader 检查进展和阻塞 |
| SilenceController | 忙碌成员长时间没有活动记录 | 标记 `Silent`，结合探测结果决定是否提醒 Leader |
| IdleController | 团队从有工作变为无可运行的工作 | 请 Leader 对照剩余目标验收或处理阻塞 |
| LoopController | 两位成员在同一任务中反复交替发言 | 附消息引用，请 Leader 判断是否需要裁决 |

### 注册和调度

一个 Main Session 使用一个 [BoardManager](../core/src/runtime/board-manager.ts)。在打开 Board 前通过 `teamwork.boards.register({ name, create, triggers })` 注册工厂。[内置注册表](../core/src/runtime/controllers/board/index.ts) 也是扩展入口。每个 BoardBinding 各自创建实例，关闭时丢弃窗口和待处理事件。恢复 Board 会保留消息历史，新实例只接收本次运行中新发布的帖子。

[reconcile(board, now)](../core/src/runtime/controllers/board/types.ts) 同步读取当前 Board，返回待更新的成员状态或待发送的消息。当前只有 SilenceController 可以标记 `Silent`。省略 `triggers` 时，成员状态变化、目标变更、消息发布、时钟推进都可触发。也可只选择 `roster.changed`、`member.changed`、`goal.changed`、`message.published`、`tick` 中的几项。Main 的通知收件箱不触发成员调谐。

两种 Controller 共用 [FIFO](../core/src/runtime/controllers/fifo.ts)。成员逐条等待接收确认。Board 每轮取出当前所有待处理变化，合并同一规则的重复触发，保留每条新帖的顺序和路由收件人。`board.messages.published` 提供本轮增量，`list({after})` 和 `read(id)` 可查历史。规则读取不会生成 Agent 阅读记录，也不会推迟 Leader 复查。所有规则读完本轮数据后，先应用状态更新，再投递系统消息，单条规则失败会单独记录。

Board Controller 的提醒沿用 `kind: "message"`。运行时根据控制器注册名填写 `sender`，例如 `system:loop` 和 `system:heartbeat`。`system:` 是保留前缀，成员不能冒用这些身份，也不能向它们投递消息。需要回应时，直接联系相关成员。可用 `references` 中的帖子 ID 回查证据，`systemId` 只用于关联[观测事件](observation.md#系统消息)，不能用作 `replyTo`。

定向提醒只发给当前 Board 上的指定成员，不写入共享历史，不触发订阅或下一轮发帖观察。主动通知进入收件人队列，忙碌成员的进展提醒随执行交付。

### RosterController

`system.` 是运行时保留的主题前缀，Leader 和其他成员都不能发布。角色可以像订阅普通主题一样在 `watch` 中精确填写 `system.roles.<role>.members.changed`，例如 `system.roles.developer.members.changed`。没有订阅者时不发帖。

首次分配、增员和移除都会生成变更。同一次发帖为同一岗位分配多人时只通知一次。原任务先入 Board，随后 `system:roster` 发布 `kind: message` 的共享帖子，正文包含岗位、人数变化、新增和移除的 ID 及变更后的名单。帖子通过普通订阅路由投递，可以用 `read_messages` 查询。订阅者应查阅当前名单和任务，再决定是否介入。岗位订阅自身变更时，最后一位成员离开后的通知不会为该岗位重新分配成员。

成员的忙闲、故障、探测和 Backend 重连不改变名单。恢复 Board 和关闭整个绑定也不产生变更通知。

### SilenceController

1. 从普通成员开始忙碌和最近一次 Backend 活动中取较晚的时间。持续 10 分钟没有新活动，SilenceController 标记 `Silent=True`。此时 `Responsive=Unknown`，原因是 `NoRecentActivity`。
2. Member Controller 按 `kind` 选择已有 Client 的 [`health` 探测](member.md#probe)，把结果写入 `Healthy`。SilenceController 只等待本次健康检查，其他探测互不阻塞。
3. 若 `Healthy=True`，继续观察。持续 30 分钟仍在忙碌且没有新活动，才向 Leader 发 `system:silence`。若没有健康探测能力，或结果为 `False`、`Unknown`，在第 2 步后就提醒。每段连续沉默最多提醒一次。

主机休眠也会使两次活动记录相隔很久。Leader 应用 `read_members` 核实当前状态，检查已有副作用，避免仅凭沉默接管或重新分派。探测不改变 Backend 的停滞判定。Heartbeat 独立检查成员是否汇报进展及 Leader 是否复查。

### Heartbeat

同一 BoardManager 的活跃 Board 共享一个时钟，每 30 秒检查一次。检查本身不调用模型。提醒间隔为 10 分钟。

- 普通成员持续忙碌时，长时间未报告进展才需要提醒。通过 `kind: "progress"` 报告进度。读取 Board、连接保活不会推迟提醒。
- 同一个待发提醒会合并。收到进展或成员空闲会清理待发提醒，延迟送达后重新计时。Codex 和 ACP 借下一次 Teamwork 工具响应带回提醒，DSH 可在下一步前交付。
- 有成员正在工作或排队时，Main 长时间没有检查团队会收到复查提醒。查看成员、目标或列举和搜索消息算复查。普通聊天和等待不算。只有未完成目标时不会触发提醒。

空闲或故障成员不会被计时器启动。事件 `member.reminder` 只能证明已产生提醒。

### LoopController

[LoopController](../core/src/runtime/controllers/board/loop.ts) 按任务和成员对观察直接消息与订阅投递。未标任务的消息单独成组。五分钟内交替发言达到八条时，向 Leader 发送消息引用。同一方向的连续发言只保留最近一条。排除 Main 收发的消息，同一帖子对同一收件人只计算一次。

发出提醒后，同一组冷却十分钟。Leader 核对引用的帖子后，如果需要裁决，在原 `task` 下发送一条 `post_message`，在 `receivers` 中同时列出双方。这会重置该组的统计和冷却。运行时只检查任务和显式收件人，不推断正文含义。告警不会暂停、拦截或重放投递。持续争论需要 Leader 主动介入。

## 持久化与恢复

[BoardStore](../core/src/board/store.ts) 将数据写到 `~/.teamwork/sessions/<harness>/<session>/<playbook>/board.sqlite`。一块 Board 同时只有一个宿主写入，Inspector 读取已提交快照。关闭观测不影响共享内容和操作历史的保存。

宿主重启后，`playbook_list` 的 `boards` 列出已有 Board。读取快照不会启动成员。新绑定按当前定义和容量恢复已加入的成员，未加入的预留名额释放。目标、消息和私有会话引用可以延续。队列、执行授权和待发通知只属于当次绑定。历史消息不会重新触发订阅。恢复工作前先核对目标、成员、消息和实际产物。
