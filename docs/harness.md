# Harness 接入

用户可能在 DSH 中委派任务，让开发者通过 Codex 执行。这里有两个独立的选择。谁掌管用户的主会话？谁负责具体成员的执行？宿主接入前者，成员 Backend 接入后者。切换某个岗位的 Harness 不会迁移用户对话。

| 主会话宿主 | 主会话标识 | 默认成员 Backend | 其他选择 |
| --- | --- | --- | --- |
| Codex 插件的 stdio MCP 服务 | `_meta.threadId` | Codex App Server | ACP 适配器 |
| DSH 进程内 Cordis 插件 | 根 Agent 的 Session ID | DSH 子 Agent | ACP 适配器 |

## Client 契约

[Controller](member.md#reconcile) 为每条输入调用一次 [Client](../core/src/runtime/client.ts)。`run(input)` 和 `steer(input)` 返回的 Promise 在插件接收消息后完成。拒绝表示投递失败。输入包含 `deliveryId`、`playbook`、单条正文 `input`、`heartbeat` 和取消信号 `signal`，路由消息还可携带 `postId` 和 `task`。关闭时等待 `close()` 清理相关资源。

| MemberObserver 回调 | 插件职责 |
| --- | --- |
| `onBusy(input)` | 接手工作时同步标忙。开始处理下一条时更新任务上下文，保持忙碌 |
| `onActivity(kind, name?)` | 上报模型、工具、等待等活动，只传类型和可选名称 |
| `onSteer(input)` | 尝试原生补充前关联消息来源，调用返回的函数报告 accepted、declined 或 unknown |
| `onResult(result)`、`onError(error)` | 提供结果或故障诊断 |
| `onIdle()` | 插件确认已无工作时通知 Controller |

Codex、DSH 和 ACP 共用[插件收件箱](../plugins/acp/src/inbox.ts)。它串行使用原生会话，仅在当前任务可接收补充时尝试原生 steer。明确拒绝时按原顺序执行，结果不明时告警并避免重放。未决的补充请求结束后才能复用会话。其他 Backend 可自行安排积压处理。MainClient 另有[投递契约](#mainclient-与宿主通知)。

### Probe

Client 可通过 `probes` 声明多项只读检查。每项提供 `kind` 和 `probe(signal)`。`kind` 是同一 Client 内唯一的能力标识，例如 `health`。Member Controller 按需选择一项执行一次，负责触发时机、超时和[结果如何写入成员状态](member.md#probe)。插件继续通过 MemberObserver 上报活动。

`probe(signal)` 只检查现有绑定，遵守 AbortSignal，不创建或恢复会话，不调用模型。返回 `status`（`True`、`False` 或 `Unknown`）、稳定的 `reason` 和可选的简短 `message`。结果对成员和观测工具可见，避免写入原始异常、对话或凭据。

| Backend | `health` 的实现和返回值 |
| --- | --- |
| Codex | 对已有线程调用 `thread/read`，关闭 `includeTurns`。active、idle 为 `True`，systemError 为 `False`，未绑定、未加载或无法确认时为 `Unknown` |
| DSH 原生子 Agent | 从宿主查询当前会话。running、idle 为 `True`，找不到时为 `Unknown` |
| ACP | 转发 Client 声明的检查。没有健康探测能力时由 Board 按缺少证据处理 |

### ClientRegistry

宿主在 Main Session 建立 ClientRegistry。打开 Board 时按 `playbook/role` 注册工厂，或者为默认 Backend 提供工厂。每个工厂接收 Member 和 MemberObserver。Controller 在首次派发时获取自己的 Client，后续输入复用。同岗位的两个人可以共享工厂，各自持有连接和执行状态。

### 绑定上下文与工具

宿主从工作目录加载 Playbook 和角色配置，在 BoardBinding 下给成员绑定身份。将角色职责、当前目标和到达的工作交给成员，按需关联 Skill。发布工具时使用绑定的 Board 和成员地址，拒绝来自失效绑定或其他执行轮次的调用。

普通成员的 Teamwork 工具仅包括 `read_members`、`read_goals`、`read_messages` 和 `post_message`。成员可以委托同队角色，但无权改写目标或切换 Board。文件系统、网络和命令权限取决于执行环境。只使用可信 Playbook、工作区和适配器。

## 会话恢复

用户恢复原来的主会话时，宿主根据 Harness、主会话 ID 和 Playbook 名找到[原 Board](board.md#持久化与恢复)。已加入成员的身份可以跨绑定延续。只有收到新工作，才需要尝试连接对应的成员 Session。

1. 调用 [BoardBinding.previousSession](../core/src/runtime/index.ts) 查候选引用。Backend、Harness 名称和类型、启动配置指纹、模型选择和工作目录都要匹配。指纹覆盖实际使用的 ACP 命令、配置的环境变量和 Codex Home。更换名称或目录会新建会话。直接在同一目录内切换登录账号无法通过指纹识别。私有引用留在宿主侧，成员不能据此获得新绑定权限。
2. 由 Backend 判断能否恢复。没有兼容引用、明确找不到会话，或适配器在提交前明确无法恢复时，可新建会话。其他错误按后端契约报告，不能假定输入从未送达。
3. 绑定成功调用 `bound` 记录新引用。新会话在提交首条提示词前用 `newSessionPrompt` 补充上下文。曾经处理过工作的成员会得到目标和最近进展、协作消息的线索，按需回查原文。复用已有会话时保留原上下文。
4. 插件自行校验原生会话和轮次，丢弃迟到的活动。`released` 解除当前连接，储存的 ID 可以继续作为候选，直到下一次绑定替换它。

失败的消息不会自动重放。若旧执行可能仍在运行，抛出 `ExecutionUnconfirmed`，由 Controller 阻断该成员并通知 Leader。若仅一次 `steer` 结果不明，报告该输入的风险。重新派发前检查旧执行、工作区和外部副作用。

## MainClient 与宿主通知

同一主会话下，各队 `main` 的 Member Controller 共用一个 MainClient。它按顺序向现有主会话交付通知，Promise 完成表示宿主已接收。用户轮次的启停由宿主控制。关闭某一块 Board 只取消该绑定的待投递输入，不能关闭其他团队共用的主会话。

Leader 在只剩必要反馈时调用 `wait_updates`。它作用于整个 Main Session，无需指定 Playbook，也不会打开 Board。等待期间，普通成员仍可处理工作。MainClient 的串行投递队列独立运行，有新通知时可以唤醒等待者。

| 返回状态 | Leader 下一步 |
| --- | --- |
| `updated` | 按 `notices` 中每条通知的 `playbook` 和 `text` 处理进展、故障或提醒 |
| `timeout` | 仍有委派工作，尚无新通知。重新判断是否还需要等待 |
| `idle` | 当前各团队均无可运行的委派工作。检查故障和验收证据 |
| `yield` | 宿主能主动通知 Main，可以结束当前轮次 |

`seconds` 是等待上限，取 0 到 45 的整数，默认 45 秒。传 0 立即检查，忙碌且没有可取通知时返回 `timeout`。超时或取消等待都不会取消成员工作。

### Codex Leader

等待成员反馈时，Leader 可以用 `wait_updates` 让当前轮次保持“怠速”，一有通知就提前返回。默认等满 45 秒仍无通知时，Leader 再判断是否继续等待。

[CodexMainClient](../plugins/codex/src/main.ts) 按主线程缓存各团队的通知。已有通知优先返回，Heartbeat 按团队合并，取出时跳过过期提醒。等待前和返回通知前都会检查 `system:idle`。对应 Board 重新有工作、目标变化或关闭后，旧的空闲提醒失效。每个主会话同时只允许一次等待，取消等待保留待取通知。

可异步处理的建议性工作可以留在后台。主轮结束后需要新输入，通知无法自行开启 Codex 对话。下一轮用 `wait_updates({seconds: 0})` 取已有通知，用 `read_members` 核对结果和故障。宿主进程重启后改查 Board，内存通知不会恢复。

### DSH Leader

[DshMainClient](../plugins/dsh/src/main.ts) 通过 `agent.steer` 通知根 Agent。委派工作仍在进行时，默认等待立即返回 `yield`。已推送的通知不会再由工具返回。恢复的子 Agent 也可能向父会话发送结束消息。插件只过滤自己创建的成员产生的重复通知，必要时等待空的父轮次结束后再投递。

## Backend 实现

### Codex App Server

[CodexClient](../plugins/codex/src/client.ts) 为每位成员按需启动私有 [stdio App Server](../plugins/codex/src/app-server.ts)，通过 `thread/resume` 恢复已保存的线程，或用 `thread/start` 创建线程。只有明确的 rollout 缺失错误会让已发起的恢复转为新建。连接断开时，已提交且未确认结束的执行需要排查。

- 使用所选 Harness 环境中 PATH 上的 `codex` 和对应的登录与配置。新建线程由 Codex 决定审批策略和 reviewer。恢复时，成员通过同一 App Server 的 `config/read` 读取当前工作目录的 `approval_policy` 和 `approvals_reviewer`，用这两项覆盖线程保存的旧值。
- 若任一项未设置，成员会创建临时线程，让 Codex 根据项目可信度和管理策略等确定两项实际值，随后取消订阅。临时线程可能初始化 MCP 服务，不绑定 Board、不接收任务。无法确定审批设置时停止恢复。
- 只支持只读和工作区写入沙箱。Codex 可按配置自动审批。成员拒绝发给客户端的交互式命令、文件与权限审批请求以及 MCP elicitation。不要假定主会话的临时权限会传递给成员。
- 启动时禁用继承的 Teamwork Leader 插件。每轮提交前分页检查实际 MCP 工具清单，若仍存在 Leader 工具就停止派发。动态工具调用还会核对 thread ID 与 turn ID。
- `turn/start` 后跟踪接收与 `turn/completed`，将结果交给 Leader。`turn/steer` 校验预期 turn ID，明确已无活动轮次时允许后续派发。模型增量和工具事件重置静默计数，连续 60 次 30 秒检查均无活动才报告停滞。系统休眠后的一次迟到检查只计一次。关闭时尝试 `turn/interrupt` 并释放进程。

### DSH 子 Agent

[会话适配器](../plugins/dsh/src/sessions.ts) 使用支持 `continuable` 的本地 Provider，先预留子会话 ID，在构建首轮工具集前绑定成员。具备会话持久化和查询服务时，后续输入送入同一子会话并等待 `subagent/end`。缺少服务时会告知 Leader，每条新输入启动新的本地子 Agent。

若 DSH 在接收前明确报告子会话无法继续，撤回旧绑定并提醒 Leader，再用新会话承接输入。运行中的 `steer` 在下一个可接收的步骤前交付。当前轮先结束时返回未送达，由插件收件箱保留该输入。

### ACP 适配器

两个宿主共享 [ACP Client](../plugins/acp/src/index.ts)。适配器命令来自宿主配置，使用本机账户环境和自身沙箱。DSH 的 shell 限制不会自动传给外部进程。Teamwork 拒绝 ACP 的额外权限申请。DSH 通过[外部 Provider](../plugins/dsh/src/acp.ts) 将每轮执行登记到宿主。

首次打开尝试 `resumeSessionId`。每次绑定都重新提供角色说明和工具。[MCP 中继](../plugins/acp/src/mcp.ts) 通过私有 Unix socket 服务一个成员。部分适配器在首轮才初始化 MCP，轮次结束仍未握手会被视为失败。调用失败会关闭连接与中继，下一条输入再尝试恢复。

`acpx.steerTurn` 明确不支持时可以排队继续。`ACP_TURN_NOT_ACTIVE` 和超时无法证明输入未送达，需要核对。避免另起一轮模拟当前轮的补充输入。

## 角色配置

[解析器](../core/src/harnesses.ts) 按字段依次采用 `~/.teamwork/config.json` 的角色覆盖、`roles/<id>/config.json` 和宿主默认值。角色覆盖只允许 `harness`、`models`，后者整体替换角色候选列表。配置在下次打开绑定时生效。省略模型时沿用角色设置或所选 Harness 的默认模型，Codex 使用本机 CLI 默认值。

若指定 `models`，提供一个按偏好排序、非空且不重复的模型 ID 数组。每个 Client 在首次提交任务前选择第一个可用候选。

- Codex 分页查询 App Server 的 `model/list`，在创建或恢复线程时指定模型。
- DSH 延续已有子会话的模型。新建时，按父 Agent 当前 Provider 公布的模型目录选择。
- ACP 读取当前会话的模型信息。若当前模型合适，直接沿用。否则在提示词提交前调用 `setModel`。

[模型偏好](../plugins/acp/src/models.ts) 随 Client 存活。成员成功完成一轮工作后，重连时优先沿用该模型，若不可用再按原顺序选择。同岗成员互不影响。新 Client 可延续宿主会话，无法从会话恢复的偏好从头选择。Core 只比较执行配置，观测日志不参与恢复。

候选用尽时向 Leader 报告，禁止切到列表外的默认模型。连接、鉴权或其他执行错误不会触发换模型重试。任何已经提交的工作都不得为了切换模型而重放。

### 常规使用

Role 的 `harness` 引用名称，`models` 选择模型。可以只写 `roles`，也可以直接使用角色定义中的名称。以下配置让开发者使用 Codex，评审者使用 DSH。

```json
{
  "roles": {
    "patch-review/developer": { "harness": "codex" },
    "patch-review/reviewer": { "harness": "dsh" }
  }
}
```

省略 `harness` 或使用保留名 `native` 时继承当前宿主环境。显式名称先查本地定义，再查[内置项](../plugins/acp/src/harnesses.ts)。内置项的名称与类型相同。

| 名称 | 在 Codex 中 | 在 DSH 中 |
| --- | --- | --- |
| `codex` | 原生 App Server | Codex ACP |
| `dsh` | DSH 的 ACP profile | 原生子 Agent |
| `claude`、`gemini`、`opencode` | 对应的 ACP 适配器 | 对应的 ACP 适配器 |

跨宿主需要预先安装对应的适配器。Teamwork 通过 acpx 探测本地入口，不自动下载。找不到入口时可在本地 `harnesses` 中显式提供 `command`。未定义名称、缺少适配器且没有命令都会阻止激活。禁用委派的角色跳过可用性检查。显式命令在首次使用时启动。

### 高级用法

在 `~/.teamwork/config.json` 中声明额外的具名 Harness。例如，开发者和评审者使用同一款 Codex，并分别加载两个目录的配置。将路径替换为已初始化的本机绝对路径。

```json
{
  "harnesses": [
    { "name": "codex", "type": "codex", "env": { "CODEX_HOME": "/home/alex/.codex" } },
    { "name": "codex2", "type": "codex", "env": { "CODEX_HOME": "/home/alex/.codex2" } }
  ],
  "roles": {
    "patch-review/developer": { "harness": "codex" },
    "patch-review/reviewer": { "harness": "codex2" }
  }
}
```

- `name` 唯一，允许覆盖同名内置项。`native` 始终保留给宿主。
- `type` 决定 Backend。类型匹配宿主时使用原生实现。其他情况优先使用显式 `command`，省略时查找该类型的内置 ACP 入口。
- `env` 是子进程的字符串环境变量覆盖。原生 DSH 共享宿主进程，无法隔离额外环境变量，配置非空 `env` 会阻止激活。
- `command` 是 ACP 程序及参数组成的数组。启动不经过交互式 shell，不能依赖 alias。新类型需要配置完整命令。
- 仅本机配置可以定义命令和环境变量。受信任的 Playbook 能按名称选择这些环境。登录凭证由各 Harness 管理。

### 迁移旧配置

将旧的 `"harnesses": {"codex": ["/opt/bin/codex-acp"]}` 改为 `"harnesses": [{"name": "codex", "type": "codex", "command": ["/opt/bin/codex-acp"]}]`。若内置项已能找到适配器，可直接删除该映射。旧对象格式会被拒绝。旧会话引用缺少启动配置指纹，升级后首次委派会建立新成员会话，共享 Board 保留。

## 接入新的 Backend

实现 Client，注册工厂，明确绑定、接收、执行完成和不可确认的分界。宿主退出时等待 `Teamwork.close()`。接入新的主会话宿主还须提供稳定会话标识、MainClient 投递方式和作用域校验。

参考 [Codex 测试](../plugins/codex/test/server.test.mjs) 与 [DSH 测试](../plugins/dsh/test/plugin.test.mjs)。覆盖同岗并发、同人串行、会话重连、工具隔离、拒绝补充输入、断线和取消。真实适配器还应走通首次派发、评审返工和重启后继续同一任务。
