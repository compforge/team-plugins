import { ClientRegistry } from '../dist/index.js'
import { memberClient } from '../../plugins/acp/dist/inbox.js'

// Exercise a serial plugin with deterministic native responses.
const plugin = (factory) => (member, observer) => {
  const backend = factory(member)
  return memberClient(observer, {
    ...backend,
    run(input) {
      input.ready()
      return backend.run(input)
    },
  })
}

export class ScriptedClients extends ClientRegistry {
  constructor(factory) {
    super(plugin(factory))
  }
  register(role, factory) {
    super.register(role, plugin(factory))
  }
}
