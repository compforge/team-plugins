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

Inspector 依次从当前 Codex Home 和本地配置中声明的 Codex Home 读取 `session_index.jsonl`，同一 ID 优先使用当前目录的名称。名称仅用于展示，改名不会改变排序。没有可读名称时显示 ID。

## 查看 Board

**All Playbooks** 合并展示各队数据，点击 Playbook 标签聚焦一个团队。合并只发生在 Inspector，成员的工具访问仍限定在自己的 Board。

- **Members** 每位成员一行，展示地址、阶段、待处理数和最近进度。悬停、键盘聚焦或点击 **···** 查看完整身份、运行配置、活动时间、条件和进度详情。点击成员名跳到 Timeline，点击进度预览阅读原帖，点击详情中的 **History** 查看该成员在本 Board 的历史汇报。刚排队的成员可能尚未加入。
- **Goals** 按创建时间列出未完成目标。在 Timeline 选择 **Goals**，按目标 ID 对照 `board.goal_added`、`board.goal_updated` 和 `board.goal_completed` 中的各版内容。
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

在 **Graph** 查看两种相关证据。Board 图把发送者、主题和成员连起来，订阅虚线来自 Playbook 定义。协作图按逐条投递记录展示触发来源。点击节点或展开路径可以回查消息和事件。

以开发者发了 `changes.ready`、评审者却没有动作为例，依次检查以下位置。

1. 在 Board 核对 Playbook、主题拼写、直接收件人和任务标识。对照实际加载的 `watch` 配置。
2. 检查名额、故障和 Leader 通知。[循环提醒](board.md#loopcontroller)只提供消息引用，正常投递继续。
3. 通过 `member.queued` 的 `deliveryId` 查找 `member.delivered` 或 `member.delivery_failed`。方法字段显示 Controller 选择的 run 或 steer。
4. 如有原生补充尝试，同一个 ID 能查到 `member.steered`。用成员地址和时间查看相邻活动。仅凭投递确认无法推断处理结果。

## 阅读时间线

**Timeline** 按时间合并 Board 操作和观测事件。**Activity** 和 **Context usage** 分别设置时间范围。`15m`、`1h`、`6h` 相对当前范围内最新观测时间滚动。选本地时间 **From**、**To** 后点 **Apply** 固定范围。**All time** 只重置所在面板。切换会话或团队会重置两者。

**Activity** 按成员分行，按时间展示 [Member Status](member.md#状态与失败处理) 的变化。

- **Phase** 横条表示状态持续的时间。灰色 Queued 表示等待投递，绿色 Running 表示正在工作，红色 Faulted 表示投递受阻。Idle 留白。工作中收到更多输入仍显示 Running。发生故障时，红条从故障发生的时刻开始。虚线标记没有结束记录的区间，最长画到所属绑定的最后一次观测。
- **Condition** 黄色斜纹标记 Silent 持续的区间。悬浮查看该时段的 Ready、Responsive 和沉默状态。探测点表示检查结论，点击可查看 `kind`、Condition 和原因。后端能响应健康检查时，成员仍可能处于沉默状态。
- **Event** 区分消息发布与投递、进展汇报、失败、心跳、循环协作和沉默提醒。单次失败会留下事件点。勾选 **Show Board reads** 或选中 `board.read` 事件类型可显示默认隐藏的读取记录。

点击横条或从下拉框选择区间可放大并查看该成员的事件。**Longest running interval** 定位最长的运行时段。不同成员的重叠活动会同时显示。历史区间依赖事件日志，只有 Board 操作时无法还原完整的成员状态。

`member.activity` 是插件上报的活动样本，`member.silent` 表示最近缺少活动证据。每项探测首次返回或状态、原因变化时记录 `member.probed`。Timeline 同时展示请求的 `kind` 和写入的 Condition，例如 `health · Healthy=True · ThreadActive`。重复结果会刷新成员状态中的 `lastProbeTime`，不会追加相同的事件。要核对最近一次检查时间，查看运行中 Board 的 `read_members`。

### 系统消息

在 Timeline 按事件的 `source` 定位 Board Controller。例如，`source` 为 `loop` 的提醒在成员收到的消息中显示为 `sender: "system:loop"`。规则产生提醒时记录 `controller.triggered`，用 `systemId` 关联系统消息，`postIds` 可以回查触发告警的共享帖子。冷却或同轮已有告警时可见 `controller.suppressed`，规则异常记录为 `controller.failed`。未命中的时钟检查不产生告警事件。

`system_message.delivered` 表示 Client 接收主动通知或插件取走成员提醒。成员已报告进展、结束工作或关闭绑定时，未取走的进展提醒记录为 `system_message.expired`。交付确认不代表 Agent 已采取行动。定向提醒不计入共享帖子或直接委派次数。通过系统主题发布的帖子记录为 `board.published`，按订阅统计投递。

`member.removed` 记录移除前的阶段、待投递数、是否强制及已有故障。时间线在此结束该成员的区间，历史记录保留。区间结束只表示绑定失效，不能证明旧进程已停止。

### 委派与投递统计

**Overview** 按团队和角色汇总委派次数。普通成员的每个直接或订阅触发计一次，包含仍在队列中的输入。**Delivery sources** 按输入来源汇总，**Message delivery** 展示每条消息从入队到接收或失败的耗时。Main 的通知单独记录。忙碌时段内可以接收多条消息，无法据此逐条分摊工作时间。

```sh
teamwork sessions
teamwork stats <thread-id>
teamwork tail <thread-id>
```

这些命令读取 Codex 日志。`stats` 按每次运行输出摘要，`delegation` 中包含 `assignments`、`subscriptions` 和 `byRole`。`roster` 可以对照最近活动、进展和提醒时间。目标统计仅覆盖当次记录，完整在办目标看 Board。仅记录元数据时，摘要中的 `progress` 只保留消息 ID 和汇报时间。`tail` 从头输出完整 JSON 行并跟随追加。

### 上下文使用

在有 Codex 记录的 Timeline 中，Inspector 在启动时加载当前目录及[具名 Harness](harness.md#角色配置) 的 Codex Home，按主线程与成员绑定记录的目录标识读取对应 `sessions` 下的 rollout。如果记录的目录中没有 Main 的采样，Inspector 会按 Main 线程 ID 在其余已配置的 Codex Home 中查找。以 `token_count` 中的 `last_token_usage.total_tokens` 为样本，显示最新用量和可用时的窗口占比。只在内存保留时间、计数和窗口大小，原始对话不会写入 Teamwork 或传给浏览器。

Main 跨团队共享。替换成员会话后另起曲线。缺样时留空，下降本身不能证明发生过压缩。没有相应用量样本的会话仍可查看活动。

## Leader 与人类输入

`member.delivered` 表示 MainClient 已经把通知交给宿主。Codex 可能还在缓存通知。判断 Leader 是否处理过，要继续查看后续的 Board 操作和对话。

在 Codex `/hooks` 中审阅并信任可选的 Teamwork Hook 后，`user.input` 可以记录成员空闲期间的追问。**Overview → Human inputs** 或 **Timeline → Human** 可以查看原话和时间。输入事件本身无法证明用户批准了某个动作。向成员共享指令仍需显式发布。

首次 Board 写入后，主会话通过本地 Unix socket 接收 Hook 转发的输入，直到宿主关闭。每条输入只记在本进程首个绑定下，可能涉及其他团队或无关话题。首条请求通常早于监听器启动，历史不补录。未信任 Hook、数据过大或 socket 不可用时会有缺口。

## 事件契约

[事件](../core/src/observation/events.ts) 以唯一 ID、UTC 时间、`activationId` 和类型关联。`playbook.activated` 记录 Playbook、实际文件的相对路径、来源和从零开始的层级。指纹覆盖已加载的指引、授权、工具、订阅和配置。`playbook.closed` 标记绑定结束。

- `board.published` 的 `role` 是发布成员 ID，完整模式下 `input.sender` 是发送者的本地地址。Board 操作记录保留发布时的岗位，供角色筛选使用。`postId` 可关联消息和队列。
- `member.bound` 绑定成员会话，记录 `harness`、`harnessType`、`backend` 和可用的 `model`。`member.released` 结束当前连接的关联，摘要清除匹配绑定。持久化引用仍可供下次[恢复会话](harness.md#会话恢复)使用。
- `member.steered` 的 `accepted` 表示原生补充成功，`declined` 表示插件将另行处理，`unknown` 表示需要核实是否送达。`member.completed` 仅记录一次结果，成员是否空闲由插件独立报告。

日志在调度路径外串行追加，正常关闭时等待写完。写入失败会停止该记录器并输出诊断。异常退出可能丢失待写事件，读取时忽略末尾未完成行。事件日志只用于观察，恢复依赖 Board 和宿主会话。

## 本地数据与隐私

每块 Board 存放在 `~/.teamwork/sessions/<harness>/<session>/<playbook>/board.sqlite`。Codex 和 DSH 各自在同一主会话下共用 `~/.teamwork/sessions/<harness>/<session>/events.jsonl`。Board 覆盖保存最新成员快照，事件日志按会话追加，目前没有按大小自动轮转。

在 Codex MCP 服务或 DSH 宿主进程的环境中设置 `TEAMWORK_OBSERVATION`。确认环境变量确实传给插件进程。

| 设置 | 日志内容 |
| --- | --- |
| `full`（Codex 默认） | 目标、消息、成员结果和失败信息。启用 Hook 后还可包含人类输入 |
| `metadata`（DSH 默认） | 保留事件元数据，省略人类输入正文、目标正文、消息载荷和结果 |
| `off` | 停止生成观测日志 |

这些设置不改变 Board 保存的完整内容，也不删除旧记录。日志对部分凭据字段和常见密钥格式脱敏，自由文本仍可能含敏感信息。文件创建时仅属主可读写，没有自动过期。停止写入后，移除日志文件会保留 Board，删除整个会话目录则会丢失其中所有团队的 Board。
