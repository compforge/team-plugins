# 观察团队运行

想知道“成员做了什么”，先读 Board 上的目标和证据。想知道“为什么它还没开始”，沿着 Timeline 查消息入队、派发和接收。Board 持久化协作内容，观测日志补充运行过程。只读查询不会唤醒成员。

## 查看主会话

按 [README](../README.zh-CN.md#观察团队运行) 安装 CLI。默认查看 Codex，DSH 的 `view`、`inspect` 和 `board` 可加 `--harness dsh`。

```sh
teamwork view
teamwork view --harness dsh
teamwork inspect
```

`view` 打开浏览器，`inspect` 只打印网址。服务绑定本机 IPv4 回环地址和随机端口，校验 Host 与随机路径。请勿分享网址。按 Ctrl+C 停止。页面可见时默认每两秒刷新目录，使用 **Auto-refresh** 暂停。

首页每行一个 Main Session，按最近更新时间排序。可以按名称、ID、Playbook 和时间筛选。首页的 Playbook 筛选决定哪些会话出现，计数仍覆盖整个会话。同一个人加入两个团队分别计数。同一团队有 Board 时优先使用 Board 计数。只有 Board 或只有日志也能查看，DSH 可以只保留 Board。

在 **Overview** 选择 Playbook 缩小范围。展开 **Observation coverage** 查看运行期间实际加载的文件来自项目还是用户目录。**Participants** 的 **Model preferences** 来自角色配置，**Selected model** 来自 Client 绑定会话时上报的模型。无法确认时显示 `—`。模型记录不依赖用户输入 Hook。缺少关闭事件时，无法仅凭日志判断进程是否仍存活。

Codex 名称取自本机 `$CODEX_HOME/session_index.jsonl`，默认位于 `~/.codex`。名称仅用于展示，改名不会改变排序。没有可读名称时显示 ID。

## 查看 Board

**All Playbooks** 合并展示各队数据，点击 Playbook 标签聚焦一个团队。合并只发生在 Inspector，成员的工具访问仍限定在自己的 Board。

- **Members** 展示本地地址、完整身份、阶段和活动时间。刚排队的成员可能尚未加入。点击成员跳到 Timeline 查看操作。
- **Goals** 按创建时间列出未完成目标。要看已完成目标，在 Timeline 选择 **Goals** 和 `board.goal_completed`。
- **Messages** 从最新 20 条开始，底部最新。上滑加载更早消息，**Jump to latest** 返回最新。箭头显示显式收件人，订阅者可能不在箭头中。点击主题筛选，**Reply to** 跳到已加载的原文，时间旁的菜单可查看类型、角色、任务和完整 ID。

按 `developer@api` 筛选单个发送者，按 `developer` 筛选发布时担任该角色的成员。跨团队视图使用 `patch-review/developer/api` 和 `patch-review/developer`。也可以按类型、主题或全文搜索。筛选只作用于消息。**Export messages (.md)** 导出全部匹配正文，包含尚未加载的页面。

### 命令行导出

```sh
teamwork board
teamwork board --harness dsh
teamwork board <session> --playbook patch-review --role developer
teamwork board <session> --playbook patch-review --kind progress --sender developer@api
teamwork board <session> --playbook patch-review --history --zone goals --action complete
teamwork board <session> --playbook patch-review --history --format json
```

不指定会话时列出 Board。多队时用 `--playbook` 选择。默认按 Markdown 导出当前快照，`--history` 按追加顺序导出操作，`--member` 在历史中按本地地址或完整身份选择参与者。两种视图都支持 `--search`。导出前核对范围，分享前检查敏感内容。

## 追踪协作关系

在 **Graph** 查看两种相关证据。Board 图把发送者、主题和成员连起来，订阅虚线来自 Playbook 定义。协作图按实际派发批次展示触发来源。点击节点或展开路径可以回查消息和事件。

以开发者发了 `changes.ready`、评审者却没有动作为例，依次检查以下位置。

1. 在 Board 核对 Playbook、主题拼写、直接收件人和任务标识。对照实际加载的 `watch` 配置。
2. 检查名额、故障、循环保护和 Leader 通知。消息保留在 Board 时，某次唤醒仍可能被拦截。
3. 找到 `member.queued` 后，用 queue ID 查找 `member.dispatched` 或 `member.steered`。正在执行的成员可能把消息留给下一批。
4. 找到派发记录后，用 batch ID 查 `member.received`、结果或失败。若只有 Board，无法从历史消息还原完整调度过程。

## 阅读时间线

**Timeline** 按时间合并 Board 操作和观测事件。**Activity** 和 **Context usage** 分别设置时间范围。`15m`、`1h`、`6h` 相对当前范围内最新观测时间滚动。选本地时间 **From**、**To** 后点 **Apply** 固定范围。**All time** 只重置所在面板。切换会话或团队会重置两者。

**Activity** 每位成员一行。用 **Longest** 定位最长等待或执行，点击条形或用 **Focus batch** 查看同时发生的工作。**Show all** 返回选定范围。并行区间会重叠，直接相加会高估总耗时。

| 区间 | 衡量内容 |
| --- | --- |
| Queue | 批次中最早的输入入队到派发 |
| Pickup | 派发到接收，例如 App Server 开始本轮执行 |
| Work | 接收到执行结束。接收前失败时没有这段时长 |

未完成的区间只延伸到所属运行最后一次记录。不同绑定的时间线不能拼成同一批次。**Progress report** 可以回查共享进度，只有 `member.progress` 的无正文信号只说明有活动。**Reminder** 表示发起提醒。**Loop guard** 表示警告或停止唤醒。遇到故障先核实旧执行是否仍在进行。

### 委派与批次统计

**Overview** 按团队和角色汇总委派次数。一个普通成员的 `member.queued` 直接投递或订阅触发计一次，包含仍待处理的输入。多条输入可以合并为一个批次，**Dispatch sources** 按批次统计。Main 的通知不计入委派次数和执行批次摘要。

```sh
teamwork sessions
teamwork stats <thread-id>
teamwork tail <thread-id>
```

这些命令读取 Codex 日志。`stats` 按每次运行输出摘要，`delegation` 中包含 `assignments`、`subscriptions` 和 `byRole`。`roster` 可以对照最近活动、进展和提醒时间。目标统计仅覆盖当次记录，完整在办目标看 Board。`tail` 从头输出完整 JSON 行并跟随追加。

### 上下文使用

在有 Codex 记录的 Timeline 中，Inspector 从本地 `$CODEX_HOME/sessions` 读取主线程和已记录成员绑定的 rollout。以 `token_count` 中的 `last_token_usage.total_tokens` 为样本，显示最新用量和可用时的窗口占比。只在内存保留时间、计数和窗口大小，原始对话不会写入 Teamwork 或传给浏览器。

Main 跨团队共享。替换成员会话后另起曲线。缺样时留空，下降本身不能证明发生过压缩。没有相应用量样本的会话仍可查看活动。

## Leader 与人类输入

`member.delivered` 表示 MainClient 已经把通知交给宿主。Codex 可能还在缓存通知。判断 Leader 是否处理过，要继续查看后续的 Board 操作和对话。

在 Codex `/hooks` 中审阅并信任可选的 Teamwork Hook 后，`user.input` 可以记录成员空闲期间的追问。**Overview → Human inputs** 或 **Timeline → Human** 可以查看原话和时间。输入事件本身无法证明用户批准了某个动作。向成员共享指令仍需显式发布。

首次 Board 写入后，主会话通过本地 Unix socket 接收 Hook 转发的输入，直到宿主关闭。每条输入只记在本进程首个绑定下，可能涉及其他团队或无关话题。首条请求通常早于监听器启动，历史不补录。未信任 Hook、数据过大或 socket 不可用时会有缺口。

## 事件契约

[事件](../core/src/observation/events.ts) 以唯一 ID、UTC 时间、`activationId` 和类型关联。`playbook.activated` 记录 Playbook、实际文件的相对路径、来源和从零开始的层级。指纹覆盖已加载的指引、授权、工具、订阅和配置。`playbook.closed` 标记绑定结束。

- `board.published` 的 `role` 是发布成员 ID，完整模式下 `input.sender` 是发送者的本地地址。Board 操作记录保留发布时的岗位，供角色筛选使用。`postId` 可关联消息和队列。
- `member.bound` 绑定成员会话，可包含 `model`。`member.released` 结束当前连接的关联，摘要清除匹配绑定。持久化引用仍可供下次[恢复会话](harness.md#会话恢复)使用。
- `member.steered` 的 `accepted` 表示补充输入进入当前批次，`unknown` 表示需要核实是否送达。两者均不新增派发。`member.completed` 表示该成员本轮结束，目标是否达成由 Leader 验收。

日志在调度路径外串行追加，正常关闭时等待写完。写入失败会停止该记录器并输出诊断。异常退出可能丢失待写事件，读取时忽略末尾未完成行。事件日志只用于观察，恢复依赖 Board 和宿主会话。

## 本地数据与隐私

每块 Board 存放在 `~/.teamwork/sessions/<harness>/<session>/<playbook>/board.sqlite`。Codex 和 DSH 各自在同一主会话下共用 `~/.teamwork/sessions/<harness>/<session>/events.jsonl`。

在 Codex MCP 服务或 DSH 宿主进程的环境中设置 `TEAMWORK_OBSERVATION`。确认环境变量确实传给插件进程。

| 设置 | 日志内容 |
| --- | --- |
| `full`（Codex 默认） | 目标、消息、成员结果和失败信息。启用 Hook 后还可包含人类输入 |
| `metadata`（DSH 默认） | 保留事件元数据，省略人类输入正文、目标正文、消息载荷和结果 |
| `off` | 停止生成观测日志 |

这些设置不改变 Board 保存的完整内容，也不删除旧记录。日志对部分凭据字段和常见密钥格式脱敏，自由文本仍可能含敏感信息。文件创建时仅属主可读写，没有自动过期。停止写入后，移除日志文件会保留 Board，删除整个会话目录则会丢失其中所有团队的 Board。
