[English](README.md) · [简体中文](README.zh-CN.md)

# Teamwork

在 Codex 或 DeepSeek Harness（DSH）里交付一个目标，让多个 Agent 按分工协作。你继续和当前 Agent 对话。它担任 Leader，负责明确目标、分派工作、裁决分歧和验收结果。

[Playbook](https://github.com/compforge/playbooks) 描述团队有哪些角色、各自做什么、关心什么变化。你可以按角色选择模型。成员在各自的会话里工作，独立任务可以并行。团队在 Board 上共享目标、进展和成果。Teamwork 根据收件人和主题订阅投递消息，Leader 和其他成员都能按需参与。

## 工作原理

以仓库自带的 [patch-review](examples/patch-review/PLAYBOOK.md) 为例。你要求修复日期过滤问题并提供独立评审。Leader 把修复交给开发者，之后开发者和评审者可以直接协作。

![Leader 派发修复，开发者发布 A，评审要求修改，开发者发布 B，评审通过后 Leader 验收](docs/teamwork.svg)

开发者发布 `changes.ready`，订阅该主题的评审者就能开始检查。发现问题时，`reviews.changes_requested` 会让开发者继续修改。Leader 订阅了 `reviews.approved`。收到评审通过的消息后，Leader 核对评审和测试对应的版本是否都是 B，再向你交付。首版就通过时，团队可以跳过返工。

## 快速开始

任选一个宿主。以下行为以 `main` 源码为准，市场和分发分支提供已发布版本，可能晚于源码。要验证最新实现，见[从源码构建](#从源码构建)。

### Codex

准备已登录、支持插件和 App Server 动态工具的 Codex CLI（已验证 0.180.0）。插件需要在 PATH 中找到 Node.js 24 和 `codex`。

**首次安装**时，使用 GitHub 仓库地址 `compforge/teamwork`。

```sh
codex plugin marketplace add compforge/teamwork
codex plugin add teamwork@teamwork
```

**升级**时，使用已注册的市场名 `teamwork`。第一条命令刷新 Git 市场和已安装的插件，第二条命令的 `VERSION` 列显示本机版本。

```sh
codex plugin marketplace upgrade teamwork
codex plugin list -m teamwork
```

安装或升级后重启 Codex。如果提示 `not configured as a Git marketplace`，运行 `codex plugin marketplace list` 核对市场名和来源。[从源码构建](#从源码构建)的本地市场有单独的更新步骤。

默认成员通过 Codex App Server 执行，使用本机 CLI 的登录和沙箱配置。新建和恢复线程都使用所选 [Harness](docs/harness.md#codex-app-server) 的审批策略和 reviewer。Codex 可按配置自动审批，发给成员的交互式请求会被拒绝。仅支持只读和工作区写入沙箱，请先检查工作区权限。

### DeepSeek Harness

在 DSH `0.3.0-rc.4` 中安装 `@compforge/dsh-teamwork`，默认成员使用 DSH 子 Agent。

- 在「插件 → 添加插件」粘贴 `https://github.com/compforge/teamwork.git#dist-dsh`。
- 如需通过索引接收更新，在「实验性插件」开启「自定义插件索引」，进入「插件 → 发现 → 添加索引源」，输入 `https://compforge.github.io/teamwork/index.json`，选择兼容版本。每个版本固定到一个 Git 提交。

### 安装 Playbook

只在可信项目中使用可信 Playbook。从本仓库根目录执行以下命令，将路径换成你的项目。选择尚未安装 `patch-review` 的项目。

```sh
project=/path/to/project
mkdir -p "$project/.agents/playbooks"
cp -R examples/patch-review "$project/.agents/playbooks/"
```

也可以把完整的 [Shipyard](https://github.com/compforge/playbooks/tree/main/playbooks/shipyard) 目录放到 `~/.agents/playbooks/shipyard`，供多个项目共用。Teamwork 支持 [Playbook Spec 0.4](https://github.com/compforge/playbooks/blob/main/spec/agent-playbooks-spec.zh-CN.md)。项目文件能覆盖用户目录中的角色和授权规则，详见[配置优先级](docs/board.md#定义与作用域)。

### 发起第一次协作

在目标项目打开新对话，先问「有哪些可用的 Playbook？」。确认列表中有 `patch-review`，再用项目里的实际问题替换以下示例。

> 用 patch-review 修复 CSV 日期过滤，兼容原有格式。时区约定不清楚时先问我。交付时给我最终 diff、测试结果和同一版本的评审结论。

## 使用团队

- **分工与兜底**。有合适角色且名额允许时，Leader 优先委派。缺少角色或无法委派时，Leader 说明限制并在权限内补位。独立评审和人工审批要求仍然有效。
- **同时使用多个团队**。同一段主会话可以领导多个 Playbook。每个 Playbook 有独立的 Board。Leader 可查看各团队的角色、成员和目标，其他成员只能访问本团队。定向消息也对本团队所有成员可见。
- **等待结果**。Leader 可以先推进独立工作，再用 `wait_updates` 等待各团队的进展。Codex 在当前轮次内等待，结束后需要新输入才能继续。DSH 可以主动唤醒 Leader。即使全员空闲，Leader 仍需验收。
- **裁决分歧**。两位成员在同一任务上反复往来时，Leader 会收到附带消息引用的[循环提醒](docs/board.md#loopcontroller)，消息照常投递。需要裁决时，Leader 在同一任务下发一条消息，直接把决定告诉双方。
- **继续工作**。恢复原主会话后，可以说「继续之前的修复，先核对上次的改动」。Board 保留目标和消息。有新工作时，Teamwork 会尝试复用成员会话。旧队列不会重放，执行结果不明时先检查文件和外部操作。

## 配置成员

同一角色可以有多个成员，共享配置，各自保留独立会话。要让开发者和评审者使用不同模型，可在 `~/.teamwork/config.json` 按角色覆盖。将示例模型名换成可用的 ID。

```json
{
  "roles": {
    "patch-review/developer": { "models": ["coding-model", "general-model"] },
    "patch-review/reviewer": { "models": ["review-model"] }
  }
}
```

将旧配置 `"model": "id"` 改为 `"models": ["id"]`。宿主配置整体覆盖角色的候选列表。每个成员首次按顺序选择第一个可用模型，重连时优先沿用上次成功使用的模型。所有候选都不可用时，向 Leader 报告阻塞。省略 `models` 时沿用角色配置或所选 Harness 的默认值。

角色的 `harness` 可直接引用 `codex`、`dsh`、`claude`、`gemini` 或 `opencode`，无需配置 `harnesses`。跨宿主需安装对应的 ACP 适配器。配置第二套 Codex 环境或将旧命令映射迁移到数组格式，见 [Harness 接入](docs/harness.md#角色配置)。

在 Playbook 根目录的 `config.json` 设置 `{"maxMembers": 4}` 限制团队总人数，在 `roles/developer/config.json` 设置 `{"maxMembers": 2}` 限制开发者人数。Leader 不占名额，空闲成员仍占名额。省略表示该层不限，设为 0 停止该范围内的委派。

## 观察团队运行

CLI 和 Inspector 可选。在仓库根目录用 Node.js 24 和 pnpm 10 执行 `make install`，将 `~/.local/bin` 加入 PATH。可用 `PREFIX=/your/prefix` 自定义安装前缀。

```sh
cd "$project"
teamwork list
teamwork validate --name patch-review
teamwork sessions
teamwork view
```

在 Inspector 选择主会话。用 **Board** 看共享消息，用 **Graph** 查看消息如何在成员间传递，用 **Timeline** 追踪系统提醒、排查等待和执行耗时。DSH 使用 `teamwork view --harness dsh`。

Board 在本机保存完整共享内容。关闭观测也会保留 Board。启用可选 Codex Hook 后，日志可能包含你发给 Leader 的原话。分享前请查阅[本地数据与隐私](docs/observation.md#本地数据与隐私)。

## 从源码构建

使用 Node.js `^24.22.3 || >=26.13.1` 和 pnpm 10。在本仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm teamwork validate ./examples/patch-review
```

### Codex 本地市场

本地市场和 Git 市场都叫 `teamwork`。切换来源时，先运行一次 `codex plugin marketplace remove teamwork` 移除原注册。使用本地构建时，在仓库根目录执行以下命令。

```sh
codex plugin marketplace add "$PWD/dist/codex"
codex plugin add teamwork@teamwork
```

本地市场不支持 `marketplace upgrade`。源码变更后，运行 `pnpm build`，再次执行 `codex plugin add teamwork@teamwork` 并重启 Codex。要恢复接收正式版本，移除本地市场注册，再按 [Git 市场首次安装](#codex) 操作。

### DSH 本地插件

从现有开发 profile 安装，执行 `dsh plugin --profile <profile> add ./plugins/dsh`。源码更新后重新构建并重启宿主。

## 延伸阅读

[成员与调度](docs/member.md) · [Board 协作](docs/board.md) · [Harness 接入](docs/harness.md) · [观察与排查](docs/observation.md) · [开发指南](AGENTS.md)
