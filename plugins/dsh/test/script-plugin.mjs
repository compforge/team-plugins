import { Script, reviewScript } from './script.mjs'
export const name = 'teamwork-script'
export const inject = ['llm']
export function apply(ctx) {
  ctx.llm.registerAdapter(['script'], new Script(reviewScript))
}
