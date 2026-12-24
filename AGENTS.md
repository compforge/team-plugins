# 开发 Teamwork

## 定位与边界

[Playbook Spec](https://github.com/compforge/playbooks/blob/main/spec/agent-playbooks-spec.zh-CN.md) 描述团队如何分工协作。Teamwork 在当前对话中运行这些团队，负责把工作送到合适的成员、驱动执行并保留协作上下文。谁来评审、哪些证据足够、何时需要人参与，由 Playbook 约定。Core 不依赖具体岗位、交付阶段或宿主 SDK。

## 核心概念与整体设计

一次 Main Session 承载用户的交付意图。同一个主 Agent 可以领导多个团队，以 `<playbook>/leader/main` 分别加入各自的 Board。它负责协调、验收和在权限内兜底。一个 Role 可以由多位 Member 承担，每人有独立的身份、工作上下文和执行节奏。

Agent 在两轮执行之间无法主动感知 Board 的变化。每位 Member 有一个 Member Controller，按序投递工作。每块运行中的 Board 可以有多个 [Board Controller](docs/board.md#board-controller)，从 Leader 视角观察协作，向能解决问题的成员发系统消息。Client 封装对 Harness 的执行需求。成员把愿意共享的信息写到 Board，其他成员根据收件人和订阅主题接力。实际协作路径随消息展开。

```mermaid
flowchart TB
  U[用户] <--> L[当前对话中的 Leader]
  subgraph S[Main Session]
    L -->|指定团队并写入| A
    BM[BoardManager] --> A[Board A]
    BM --> B[Board B]
    A -.目标、成员、消息.-> BC[Board Controllers]
    BC -->|系统消息| LA
    BC -->|进展提醒| CA
    MM[MemberManager] -.索引.-> CA[A 的成员 Controller]
    MM -.索引.-> LA[A 的 Leader Controller]
    MM -.索引.-> LB[B 的 Leader Controller]
    A --> CA
    A --> LA
    B --> LB
    LA --> MC[共享 MainClient]
    LB --> MC
    CR[ClientRegistry] -.按角色创建.-> C[成员专用 Client]
    CA --> C
  end
  MC -->|通知| L
  C --> H[成员 Harness]
  H -->|成员工具| A
```

图中只展开 A 的一位普通成员。一次 BoardBinding 表示宿主在本次运行中绑定的一块 Board，日志用 `activationId` 标识该绑定。[Teamwork](core/src/runtime/teamwork.ts) 在每个 Main Session 持有平级的 BoardManager、MemberManager、ClientRegistry，分别按 Playbook 名、完整身份和角色查找 Board、成员 Controller 和 Client 工厂。MainClient 由同一会话的所有 Leader Controller 共用。

## 主流程

1. Leader 通过 `playbook_list` 发现定义，`read_members` 查看岗位和容量。读取目录不启动成员。首次 `write_goal` 或 `post_message` 打开对应 Board，创建本次运行的 BoardBinding。
2. 一条消息只进入一个 Board。团队内的 Roster 解析地址、名额和订阅。消息保存后，MessageSource 将命中的输入放入各成员队列。同一成员命中多条规则也只收到一次。
3. Member Controller 按入队顺序逐条调用成员专用 Client 的 run 或 steer，只等待接收确认。Backend 管理积压并报告成员忙闲与活动。Backend 绑定工具，尝试延续兼容的成员会话。不同成员可以并行工作。
4. 成员通过 `post_message` 分享成果。发给 Main 的消息和内部通知经该团队的 Controller 交给 MainClient。Leader 通过 `wait_updates` 等待各队进展。MainClient.wait 与投递队列独立，宿主可以返回通知或主动唤醒 Main。
5. 宿主关闭时等待 `Teamwork.close()`，取消执行、关闭 Client、释放 Board 写入权。下次打开恢复持久化内容和会话引用，从新工作开始。

## 代码地图

```text
teamwork/
├── core/
│   └── src/
│       ├── harnesses.ts        # 本地具名 Harness、角色覆盖与 Backend 选择
│       ├── loader/             # Playbook 分层发现、角色与授权规则校验
│       ├── board/              # 目标、消息、操作记录和 SQLite 存储
│       ├── runtime/
│       │   ├── teamwork.ts     # Main Session、跨团队地址解析
│       │   ├── board-manager.ts # BoardManager、规则注册和共享时钟
│       │   ├── index.ts        # BoardBinding、成员绑定、会话引用
│       │   ├── member.ts       # Member 的 metadata、spec、status
│       │   ├── manager.ts      # MemberManager 全局索引、Roster 团队内路由与容量
│       │   ├── controllers/
│       │   │   ├── fifo.ts     # 两类 Controller 共用的 FIFO
│       │   │   ├── source.ts   # 消息入队和投递触发原因
│       │   │   ├── system.ts   # 运行时系统消息
│       │   │   ├── board/      # Board 调谐、内置规则和系统消息生成
│       │   │   └── member/     # 单个成员的投递、状态与故障处理
│       │   └── client.ts       # Client 契约、ClientRegistry 和 MainClient
│       └── observation/        # 事件定义、追加日志和投递与成员活动统计
├── plugins/
│   ├── codex/
│   │   ├── plugin/             # Leader Skill、插件清单、Hook 和 MCP 配置
│   │   └── src/
│   │       ├── server.ts       # 主会话与 MCP 工具
│   │       ├── main.ts         # 主会话通知缓存与等待
│   │       ├── client.ts       # 成员会话、执行与工具绑定
│   │       └── app-server.ts   # App Server 的 stdio 连接与请求管理
│   ├── dsh/
│   │   └── src/
│   │       ├── main.ts         # 主会话主动通知
│   │       └── sessions.ts     # 子 Agent 和外部角色的生命周期
│   └── acp/
│       └── src/                # 两宿主共用的 Leader 工具、内置 ACP 入口探测和适配
├── cli/
│   ├── src/                    # 发现、校验、会话查询和 Inspector 服务
│   └── web/                    # 只读 Inspector
├── examples/
│   └── patch-review/           # 可运行的协作示例
└── scripts/
    └── distribution.mjs        # 插件打包、分发分支和市场索引
```

## 关键约束

- 先选 Board，再解析本地地址。一个 Main Session 内以 `playbook/role/name` 唯一标识成员。操作身份来自当前绑定。跨团队共享由 Leader 明确转述。权限、队列和迟到结果必须限定在原绑定内。
- 新增 Board Controller 时，写清 Goals、Members、Messages 中有哪些可核对的现象，谁能处理，收到消息后应采取什么行动。规则只发提醒，保留正常投递和 Leader 的裁决权。
- Core 负责投递顺序与方法选择，Backend 管理积压、会话和进程。插件和 CLI 通过 Core 公共入口接入。CLI 保持独立于宿主 SDK。
- 区分宿主已接收通知、成员本轮完成、团队空闲和用户目标达成。Main 的投递不计入委派工作量。只有 Leader 能对照目标验收。
- Session 复用是 best effort。执行结果不明时保留诊断信息，禁止盲目重放。Board 权限只约束协作，文件、命令和审批由 Harness 控制。
- 记录操作保留 delivery ID。观测失败不能改变调度。可选的人类输入只进入主会话日志，避免记录凭据。

## 开发、验证与发布

按 [README](README.zh-CN.md#从源码构建) 准备环境。在根目录运行 `make lint`、`make test`。共享规则在 Core 测试中覆盖，接入行为在对应宿主测试中覆盖。改动 ACP 时验证两个宿主。`pnpm smoke` 验证无界面 DSH，`pnpm smoke:git` 验证 Git 分发包。测试使用脚本化响应，协议改动还需实测真实适配器。

两个宿主独立验证和发布。改动涉及插件时，在同一 PR 中递增所有受影响插件的版本号，包括受 Core 或 ACP 共享代码改动影响的插件。PR 验证当前候选包，合入 `main` 后各自检查分发历史。同版本保留原提交并跳过发布。验证安装结果时核对相应分支。

- [Codex](.github/workflows/codex.yml) 使用 `make verify-codex`。同步更新 `plugins/codex/plugin/.codex-plugin/plugin.json`、`plugins/codex/package.json` 和 MCP 服务版本，发布到 `dist-codex`。
- [DSH](.github/workflows/dsh.yml) 使用 `make verify-dsh`。递增 `plugins/dsh/package.json` 的版本，通过 Git 安装测试后原子推送 `dist-dsh` 和 `gh-pages`，再部署市场索引。
- 跨宿主的 ACP 测试程序放在 `plugins/acp/test/`，避免依赖另一宿主的安装目录。

## 专题文档

- [Member](docs/member.md) 解释身份、生命周期和调度，修改队列、提醒和故障处理前阅读。
- [Board](docs/board.md) 解释角色寻址、消息路由、可见性、持久化和 Board Controller 的调度规则。
- [Harness](docs/harness.md) 解释 Client 契约、会话复用、工具隔离和接入步骤。
- [观察与排查](docs/observation.md) 解释 Inspector、事件与隐私边界。
