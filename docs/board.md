# Board 上的协作

Board 保存一个团队愿意共享的上下文，同时为协作提供触发条件。成员可以随时查阅本队信息，只有直接收件或订阅命中的成员才需要处理相应消息。这样，新增一条测试记录无需让整个团队都执行一轮。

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
| `write_goal` | 在指定 Board 新增或完成目标 | 无此工具 |
| `read_messages` | 选择一块 Board 查询 | 本队任意消息 |
| `post_message` | 通过完整地址或 `playbook` 选择一块 Board | 在本队使用本地地址 |

Codex Leader 第一次调用 `playbook_list` 或 Board 工具时提供项目绝对路径 `cwd`。DSH 使用根会话工作区。Leader 使用本地地址发消息时，若只有一块已打开或已保存的 Board，Teamwork 会自动选中它。多队并存时，按主题发布、回复或读取消息都应明确传 `playbook`。普通成员不能用 `playbook` 或其他团队的完整地址切换作用域。

### 角色与成员

`roles` 列出岗位的 `id`、`description`、`watch`、`assigned` 和可选 `maxMembers`。根据职责选择收件人，岗位无人时也可以发给该岗位。`members` 包含已分配的成员、地址、阶段与待处理数，首次派发中的成员也可见。Leader 还能查看本轮结果、失败和故障详情。见[成员状态](member.md#状态与失败处理)。

### 目标

目标是长期共享的交付要求。`read_goals` 按创建时间返回未完成目标。Leader 用 `write_goal({playbook, action: "add", text})` 添加，验收后用 `write_goal({playbook, action: "complete", text, createdAt})` 完成。从读取结果原样复制 `playbook`、`text`、`createdAt` 以区分同文目标。完成记录保留在历史中。

Playbook 根目录配置 `maxGoals` 限制同时打开的目标数，必须是正整数，默认 5。写入目标不会唤醒成员，派发工作要另外发消息。

## 消息模型

[消息](../core/src/board/message.ts) 的正文 `content` 必填。发布时从绑定取得 `sender`。`sender` 和 `receivers` 使用 Board 内的成员地址，例如 `developer@api`、`reviewer` 和 `main`。地址已能确定岗位，消息无需另存角色。`receivers` 指定直接收件人，`topic` 供精确订阅。二者可同时使用。`task` 关联同一件工作。当前批次只有一个任务时可以沿用它，多任务时显式指定。

一次发布涉及三种数据。

- `MessageInput` 表达发布者的意图，收件人可以是岗位或具体成员。
- `Message` 是路由解析后定稿的不可变记录，带有 Board 分配的 `id` 和 `createdAt`。`receivers` 只保存去重后的直接成员地址。只有订阅者时，该数组为空。
- `Delivery` 是投给某个成员的队列项，记录触发原因。同一条消息可对应多份投递，投递结果不改变原消息。

`Progress`、`Question`、`Answer` 共用 Message 的字段和投递机制，通过 `kind` 区分。`kind` 默认为 `message`。`question` 用于提问，`answer` 必须提供 `replyTo`。回复默认继承原任务并发给原发送人。`progress` 报告进展，省略收件人、主题和回复目标时只留下记录。四种消息遵守相同的投递规则。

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

### 常见错误

| [错误码](../core/src/errors.ts) | 下一步 |
| --- | --- |
| `GOAL_QUOTA_EXCEEDED` | 检查是否已有真正完成的目标 |
| `UNKNOWN_GOAL` | 从 `read_goals` 复制当前条目 |
| `MEMBER_QUOTA_EXCEEDED` | 查看已有成员并复用合适人选，必要时由 Leader 兜底 |
| `UNKNOWN_MEMBER` | 用 `read_members` 核对团队、角色和地址 |
| `SUSPECTED_LOOP` | 根据[循环保护](member.md#loop-guard)提示核查原消息及副作用 |

## 持久化与恢复

[BoardStore](../core/src/board/store.ts) 将数据写到 `~/.teamwork/sessions/<harness>/<session>/<playbook>/board.sqlite`。一块 Board 同时只有一个宿主写入，Inspector 读取已提交快照。关闭观测不影响共享内容和操作历史的保存。

宿主重启后，`playbook_list` 的 `boards` 列出已有 Board。读取快照不会启动成员。新绑定按当前定义和容量恢复已加入的成员，未加入的预留名额释放。目标、消息和私有会话引用可以延续。队列、执行授权和待发通知只属于当次绑定。历史消息不会重新触发订阅。恢复工作前先核对目标、成员、消息和实际产物。
