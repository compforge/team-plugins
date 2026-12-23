[English](README.md) · [简体中文](README.zh-CN.md)

# Teamwork

> Delegate a goal, not a sequence of prompts.

Teamwork 让 Codex 和 DeepSeek Harness（DSH）按 Playbook 持续推进工作，直到完成。
Playbook 记录一类工作怎么做、什么时候需要人参与。直接与你对话的 Agent 对结果负责，
已有匹配角色且能委派时，Leader 以协调为主，简单修改也交给对应成员。
没有匹配角色或确实无法委派时，Leader 在自身权限内直接处理。

每位成员独立安排自己的工作，通过共享 Board 共同完成一次交付。当前会话以主成员（`main`）加入团队。
只有主成员担任 Leader，负责判断目标是否达成。Teamwork 尽量复用每位成员的会话。
所有成员都能读取 Board。直接收件人和订阅了相应主题的成员（包括 Leader）会收到消息全文，上下文不足时再用 `read_messages` 查询。
直接发给[运行中成员](docs/architecture.md#dispatch)且 `task` 匹配的消息，后端支持时可在本轮补充。其他工作排队等下一批处理。
每位成员分享结果后即可自行回到空闲状态，其他成员可以继续工作。
[Heartbeat](docs/architecture.md#heartbeat) 提醒工作中的成员报告进度，也提醒 Leader 检查进展。
[Loop Guard](docs/architecture.md#loop-guard) 会停止重复触发的自动唤醒并通知 Leader。消息仍可读取，其他工作继续。

一个 Main Session 里的主 Agent 可以同时担任多个团队的 Leader。用 `playbook_list` 发现 Playbook，用 `read_members` 查看岗位。首次写目标或发消息时，Teamwork 自动打开对应团队的 Board。
成员通过 `read_goals`、`write_goal`（仅 Leader）、`read_members`、`read_messages` 和 `post_message` 协作。
Codex 另有两个宿主专用的桥接工具，子 Agent 使用 `codex_inbox`，Leader 使用 `codex_wait`。

[Playbook Spec](https://github.com/compforge/playbooks) 定义了可跨宿主复用的工作规范。
Teamwork 要求声明 `spec: "0.4"`，并实现了该草案的 [Board 协作契约](https://github.com/compforge/playbooks/blob/main/spec/agent-playbooks-spec.zh-CN.md#board)。
[查看示例](examples/patch-review/PLAYBOOK.md) · [阅读运行机制](docs/architecture.md)

## 选择 Playbook

把 [shipyard 目录](https://github.com/compforge/playbooks/tree/main/playbooks/shipyard)
完整复制到可信项目的 `.agents/playbooks/shipyard`，在该项目中开启对话，试试「用 shipyard 修复 CSV 的日期过滤问题并验证改动」。

要在多个项目里复用 Shipyard，可以把完整目录放在 `~/.agents/playbooks/shipyard`。
项目只需提供 `.agents/playbooks/shipyard/roles/steward/config.json` 就能替换这个文件。
Teamwork 按相对路径整文件替换，缺失的文件从下一层查找。JSON 也遵循这条规则，需写全要保留的配置。

同名 Playbook 只列一次。Teamwork 从工作目录逐级向上查找 `.agents/playbooks/<name>`，
到最近的 Git 仓库根目录为止，离工作目录越近优先级越高，最后查找用户主目录。
在 Git 仓库外，只检查工作目录和用户主目录。仅在可信工作区使用 Playbook。
即使 `PLAYBOOK.md` 来自用户主目录，[项目文件](docs/architecture.md#playbook-layers)也能改写指令、关注的消息和授权规则。

每个 Playbook 在主会话里有一块独立的 Board。Leader 可以直接给 `patch-review/developer/api` 发消息，其他团队继续工作。一条消息只能发到一块 Board。按 topic 发消息或读取消息时，用 `playbook` 指定团队。
Leader 调用 `read_members()` 和 `read_goals()` 可以查看所有团队，也可以按 `playbook` 筛选。成员只看到本队的 Board。

## 配置角色

Leader 是主成员。大家在各自的会话里共同推进同一件事。
追加任务或重启后，Teamwork 会按成员身份[尽量复用原会话](docs/sessions.md#reopening-a-board)，具体取决于对应 Harness 的恢复能力。

任何成员都可以用 `receivers: ["developer"]` 直接联系开发角色。Teamwork 优先把消息发给任务负责人，其次是该角色的首位成员。
角色空缺且有名额时，首条消息会自动创建首位成员。只有 Leader 能新增具名成员。
Leader 优先复用合适的已有成员，成员忙时将后续任务排队。
遇到相互独立的任务，例如分析两家公司的财报，可以分别派给 `researcher@acme` 和 `researcher@contoso`。
在 `PLAYBOOK.md` 同级的 `config.json` 中写入 `{"maxMembers":10}`，每块 Board 各角色合计最多 10 位成员，Leader 不计入。
另在 `roles/researcher/config.json` 写入 `{"maxMembers":1}`，则其中最多有一位研究员。
省略某一层上限时，该层不限人数。设为 0 时，该范围内不启动成员。合适的成员正忙时可以排队。确实无法委派时，Leader 应说明限制。人工审批和独立检查要求仍然有效。

Playbook 配置中的 `maxGoals` 限制同时在办的目标数，默认 5 个，初始目标也计入。
达到上限后，Leader 须先完成并移除已有目标，再添加新目标。

可在 `roles/steward/config.json` 写入 `{"model":"fast-model"}`，将示例名称替换成实际模型 ID。
可以用 `harness` 指定由哪个 Harness 运行该角色。
同一角色的成员共享配置，各自保留独立会话。默认沿用 Main 的 Harness 和模型。
如果只切换 Harness，模型使用所选 Harness 的默认值。

宿主可在 `~/.teamwork/config.json` 按 `shipyard/steward` 等角色覆盖模型或 Harness。
[配置示例](docs/sessions.md#role-harnesses) 展示了如何指定不同版本。启动命令只写在宿主配置中。
成员通过 `post_message` 和 `read_messages` [共享消息](docs/sessions.md#board-messages)。
用 `read_members` 查看各角色的职责、订阅主题和名额使用情况（`roles`），以及成员地址和执行状态（`members`）。
原生 Codex 由 Leader 按邀请中的模型启动子 Agent，MCP 无法独立确认实际使用的模型。

## Codex 插件

使用支持插件和原生子 Agent 的 Codex CLI（已验证 0.179.0），确保插件能从 PATH
找到 Node.js 24。运行以下命令安装已发布的插件。

```sh
codex plugin marketplace add compforge/teamwork
codex plugin add teamwork@teamwork
```

普通任务照常交给 Codex。试试「列出可用的 Playbook」，再说「用 shipyard 修复 CSV 过滤并验证」。
使用 Playbook 时，当前 Agent 担任 Leader，按需启动原生子 Agent，与成员共享这次对话的 Board。
同一项目中的另一段对话有自己独立的 Board。请只使用可信的 Playbook。

Leader [等待必要任务](docs/architecture.md#codex-leader)时，单次最多等待 45 秒。
成员处理完自己的队列就结束当前轮。Codex 可以自动回收空闲子 Agent。可选任务能在后台继续。
当前轮结束后，Leader 收到新输入才能读取积压通知。

本地开发时先在仓库根目录执行 `pnpm install --frozen-lockfile` 和 `pnpm build`，
再将上面的第一条命令换成 `codex plugin marketplace add "$PWD/dist/codex"`。

## 安装 CLI

准备好 Node.js 24 和 pnpm 10，在仓库根目录执行 `make install`。
CLI 和 Inspector 会打包成单个可执行文件，默认安装到 `~/.local/bin/teamwork`。
确保 `~/.local/bin` 在 PATH 中，也可用 `make install PREFIX=/your/prefix`
指定安装前缀。更新时重新执行安装命令即可。日常使用只需 Node.js。

```sh
teamwork --help
teamwork list
teamwork sessions
teamwork view
```

## 观察 Codex 中的团队协作

在 Codex 里使用 Playbook 后，在任意目录执行 `teamwork view`，默认浏览器会自动打开
Inspector。按 Ctrl+C 停止服务。若只需启动服务并打印网址，可用 `teamwork inspect`。

在首页选择主会话，或运行 `teamwork view <thread-id>` 直接进入 **Overview**。
展开 **Observation coverage** 中的一次激活记录，即可查看各文件来自哪一层。
**Graph** 展示协作关系，**Timeline** 按时间展示运行事件和 Board 操作。
这些视图和 **Board** 都可以按 Playbook 筛选。
在 **Board** 选择 **All Playbooks**，可以同时查看各团队的成员、未完成的目标和按时间合并的消息。点击 Playbook 标签即可聚焦一个团队。
[消息区](docs/observation.md#reading-the-board)默认定位到最新消息，上滑可加载更早的内容。
可以按发送者、发送时的角色、消息类型和主题筛选，再将全部匹配消息导出为 Markdown。
例如，按发送者 `developer@api` 查看某位成员的消息，按角色 `developer` 查看所有开发者的消息。
在 Shipyard 中，`developer@api` 的全局身份是 `shipyard/developer/api`。
同一个身份可以参与多个主会话，各自保留独立的协作记录。

```sh
teamwork board
teamwork board <thread-id> --playbook shipyard --role developer
teamwork board <thread-id> --playbook shipyard --history
```

即使可观测性设置为 `metadata` 或 `off`，Teamwork 仍会在本机保存完整的
[Board](docs/architecture.md#board-contract)。只共享允许该 Board 所有成员查看的信息。
旧版观测记录不会自动导入 Board。

要查看 Leader 通过 Codex 原生工具进行的协调，可在 `/hooks` 中审阅并信任
Teamwork 的两条可选 Hook。启用后，默认会在本机记录 Playbook 激活期间你发给 Leader 的原话，
包括成员空闲时的追问。在 Overview 点击 **Human inputs** 可以查看发言时间线。
发言不会自动发布到 Board。只需统计次数时，可设置 `TEAMWORK_OBSERVATION=metadata`。

插件默认在本机保存共享目标、消息和成员结果。如何只记录元数据、关闭记录或
用命令行查询，见[可观测性说明](docs/observation.md)。

## DSH 插件

在 DSH `0.3.0-rc.4` 中任选一种方式安装。

- **插件 → 添加插件**。粘贴 `https://github.com/compforge/teamwork.git#dist-dsh`，安装最新的预构建插件。
- **插件 → 发现**。先在「实验性插件」中打开「自定义插件索引」，再到「发现」点击「添加索引源」，粘贴 `https://compforge.github.io/teamwork/index.json`。选择 **Teamwork** 安装兼容版本。索引将每个版本固定到具体的 Git 提交，推荐用这种方式接收更新。

插件名为 `@compforge/dsh-teamwork`，DSH 会从配置的安装源下载运行时依赖。

## 从源码构建

使用 Node.js `^24.22.3 || >=26.13.1`、pnpm 10 和 DSH `0.3.0-rc.4`。
在本仓库根目录执行以下命令。测试使用脚本化模型，无需模型账号。

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm smoke
pnpm smoke:git
```

[CLI](cli/src/index.ts) 和[插件](plugins/) 共用 [Core](core/src/index.ts) 的加载逻辑。
在准备开展工作的目录中，用 `teamwork list` 按优先级查看各层目录，
用 `teamwork validate --name shipyard` 校验实际生效的 Playbook。
在源码仓库构建后，也可以直接传入路径，单独校验一个完整目录。

```sh
pnpm teamwork list
pnpm teamwork validate ./examples/patch-review
```

列举时只读取 Playbook 目录信息。校验时还会检查角色定义、配置和 watch，校验失败时返回非零退出码。

`pnpm smoke:git` 在临时 Git 仓库中验证预构建插件。
[分发工作流](.github/workflows/dsh.yml) 会在 PR 中执行这项检查。
要发布 DSH 新版，递增 `plugins/dsh/package.json` 的 `version`。
合入 `main` 后，工作流会同时更新 `dist-dsh` 上的插件和 `gh-pages` 上的索引，
再通过 GitHub Pages（来源选择 GitHub Actions）部署索引。
`main` 中的 [Codex 市场清单](.agents/plugins/marketplace.json) 指向 `dist-codex` 上的预构建插件。
递增 `plugins/codex/plugin/.codex-plugin/plugin.json` 的 `version` 即可发布新版。
各插件同一版本重跑时均保留原提交。

首次使用请选择一个**新 profile 名称**。第一条命令会重置同名已有 profile。
如果要装到已有 profile，跳过第一条命令，后面换成已有名称。

```sh
dsh --profile teamwork --from-default-profile web --dump-config > /dev/null
dsh plugin --profile teamwork add ./plugins/dsh
mkdir -p .agents/playbooks
cp -R examples/patch-review .agents/playbooks/
dsh teamwork
```

使用可信项目，按 DSH 的方式配置模型账号。在含有 `.agents/playbooks` 的目录开启对话。
如果要在其他项目里使用，把示例复制到该项目，在那里启动 DSH。
本地安装会链接当前仓库，源码变更后执行 `pnpm build` 并重启 DSH。

> 用 patch-review 修复 CSV 的日期过滤问题，兼容原有日期格式。
> 时区约定不明确时问我，交付时给我最终 diff 和对应版本的验证证据。

开发成员发布 `changes.ready`，评审成员被唤醒并检查改动。
如果发现问题，评审发布 `reviews.changes_requested`，同一位开发成员会被再次唤醒。
通过时发布 `reviews.approved`。团队空闲后，Leader 对照目标检查结果。
每位成员完成手头的工作后即可休息，有新任务时再各自继续。

## 用 Codex 运行 Shipyard 的架构师和开发者

安装并登录支持 ACP 的适配器，例如 `@agentclientprotocol/codex-acp`。
在 `~/.teamwork/config.json` 中填写以下内容，将路径替换成本机可执行文件的实际路径。

```json
{
  "harnesses": {"codex": ["/opt/agents/bin/codex-acp"]},
  "roles": {
    "shipyard/architect": {"harness": "codex"},
    "shipyard/developer": {"harness": "codex"}
  }
}
```

下次打开 Shipyard 时，DSH 通过适配器启动这两个角色，Codex 使用原生子 Agent。其他角色沿用各自的默认配置。
外部 Agent 会收到团队目标、分工和它主动读取的 Board 内容。
适配器沿用本机 HOME 和 CODEX_HOME 等环境，Teamwork 不读取登录文件。
外部进程使用自己的沙箱和凭据。当前版本拒绝 ACP 额外权限申请，遇到需要授权的操作
可能停下。建议先在临时工作副本中试用。

## 当前范围

- 一个主会话可以同时运行多个 Playbook。Codex、DSH 和 ACP 均支持[同一角色并行分工](docs/architecture.md#from-an-inbox-to-a-turn)。
  各后端[尽量恢复兼容的会话，无法恢复时新建](docs/sessions.md#recovering-one-member)。失败的批次不会重放。若无法确认旧执行已停止，Teamwork 会阻断该成员并通知 Leader。
- 宿主结束后，各团队的 Board 继续保留。成员有新任务时才尝试恢复原会话并重新绑定。旧问题和任务不会重放。
- 研发流程由示例 Playbook 定义，交付质量取决于各 Agent 的判断。安装和激活不会授予推送、合并或部署权限。
- [运行机制](docs/architecture.md) 说明了 Board 权限、订阅、调度以及测试覆盖范围。
