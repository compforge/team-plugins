import { Script, reviewScript } from './script.mjs'
export const name = 'teamwork-script'
export const inject = ['llm']
export function apply(ctx) {
  ctx.llm.registerAdapter(
    ['script'],
    new Script((args) =>
      reviewScript({
        ...args,
        call: (name, params) => {
          switch (name) {
            case 'playbook_delegate':
              return args.call('board_send_message', { receivers: [params.role], content: params.task })
            case 'board_list':
              return args.call('read_messages', { key: params.topic })
            case 'submit-change':
              return args.call('board_send_message', { key: 'changes.ready', content: params.text })
            case 'request-changes':
              return args.call('board_send_message', {
                key: 'reviews.changes_requested',
                content: params.text,
              })
            case 'approve':
              return args.call('board_send_message', { key: 'reviews.approved', content: params.text })
            default:
              return args.call(name, params)
          }
        },
      }),
    ),
  )
}
