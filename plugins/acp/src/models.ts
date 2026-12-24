/**
 * @spec A preference belongs to one Client. Only completed work promotes a candidate.
 * @case id=model-reconnect,desc=the catalog changes,expect=prefer the last success while available
 * @link docs/harness.md#角色配置
 */
export class ModelPreferences {
  lastSuccessful?: string

  constructor(private readonly models: readonly string[] = []) {}

  get candidates() {
    const last = this.lastSuccessful
    return last && this.models.includes(last)
      ? [last, ...this.models.filter((model) => model !== last)]
      : this.models
  }

  select(available: readonly string[]) {
    const model = this.candidates.find((candidate) => available.includes(candidate))
    if (!model) throw new Error('No available model among ' + this.models.join(', '))
    return model
  }
}
