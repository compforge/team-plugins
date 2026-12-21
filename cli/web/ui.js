export const $ = (s) => document.querySelector(s)
export const short = (id) => (id?.length > 16 ? id.slice(0, 6) + '…' + id.slice(-4) : id)
export const clock = (t) => new Date(t).toLocaleTimeString('en-GB')
export const date = (t) =>
  new Date(t).toLocaleString('en-GB', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
export const duration = (ms) =>
  ms == null
    ? '—'
    : ms < 1000
      ? ms + ' ms'
      : ms < 60000
        ? (ms / 1000).toFixed(1) + ' s'
        : Math.floor(ms / 60000) + 'm ' + Math.floor((ms / 1000) % 60) + 's'
export const unique = (list) => [...new Set(list)]
export const small = (text) => el('small', '', text)
export const role = (text) => el('span', 'role', text)
export const json = (value) => el('pre', '', JSON.stringify(value, null, 2))
export function el(tag, cls, ...children) {
  const n = document.createElement(tag)
  n.className = cls
  n.append(...children)
  return n
}
export function button(label, click, cls = 'link') {
  const n = el('button', cls, label)
  n.onclick = click
  return n
}
export function panel(title, ...children) {
  const n = el('section', 'panel', el('h2', '', title), ...children)
  $('#content').append(n)
  return n
}
export function detail(id, labels, ...children) {
  const n = el('details', '', el('summary', 'row', ...labels), ...children)
  n.dataset.id = id
  return n
}
export function table(headers, rows) {
  const tr = (tag, row) => el('tr', '', ...row.map((v) => el(tag, '', v)))
  return el(
    'table',
    '',
    el('thead', '', tr('th', headers)),
    el('tbody', '', ...rows.map((row) => tr('td', row))),
  )
}
export function options(node, items, value) {
  if (JSON.stringify([...node.options].map((o) => [o.value, o.text])) !== JSON.stringify(items))
    node.replaceChildren(...items.map(([id, label]) => new Option(label, id)))
  node.value = items.some(([id]) => id === value) ? value : ''
}
export function metrics(...items) {
  $('#metrics').replaceChildren(
    ...items.map(([label, value, hint]) =>
      el('div', 'card', small(label), el('strong', '', String(value)), el('p', '', hint)),
    ),
  )
}
