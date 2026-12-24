import { createAgentRegistry } from 'acpx/runtime'

// @spec Only locally installed adapters can be selected by a Playbook without a host override.
// @case id=missing-adapter,desc=the registry offers a package executor,expect=fail activation without downloading code
// @link docs/harness.md#角色配置
const registry = createAgentRegistry()
export const installedAdapters = new Map(
  ['codex', 'dsh', 'claude', 'gemini', 'opencode'].map(
    (type) =>
      [
        type,
        () => {
          const launch = registry.inspect(type === 'dsh' ? 'deepseek-harness' : type)?.launch
          return launch?.kind === 'installed' ? launch.argv : undefined
        },
      ] as const,
  ),
)
