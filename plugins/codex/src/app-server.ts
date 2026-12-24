import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { createInterface } from 'node:readline'
import { z } from 'zod'

const packet = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
})

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
  }
}

/** One private stdio connection per member. No listener, shared thread or shell. */
export class AppServer {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>
  private readonly pending = new Map<number, PromiseWithResolvers<unknown>>()
  private seq = 0
  private stopped?: Error
  private readonly exited: Promise<void>
  private closing?: Promise<void>
  constructor(
    cwd: string,
    private readonly onEvent: (method: string, params: unknown) => void,
    private readonly onRequest: (method: string, params: unknown) => unknown,
    private readonly disconnected: (error: Error) => void,
    env?: Record<string, string>,
  ) {
    this.child = spawn('codex', ['app-server', '-c', 'plugins.teamwork@teamwork.enabled=false'], {
      cwd,
      env: env ? { ...process.env, ...env } : undefined,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    this.exited = new Promise((resolve) => this.child.once('close', () => resolve()))
    this.child.on('error', (error) => this.stop(error))
    this.child.stdin.on('error', (error) => this.stop(error))
    const lines = createInterface({ input: this.child.stdout })
    lines.on('error', (error) => this.stop(error))
    lines.on('close', () => this.stop(new Error('Codex App Server disconnected')))
    lines.on('line', (line) => {
      if (this.stopped) return
      try {
        const { id, method, params, error, result } = packet.parse(JSON.parse(line))
        if (method) {
          if (id === undefined) this.onEvent(method, params)
          else {
            const reply = this.onRequest(method, params)
            this.send(
              reply === undefined
                ? { id, error: { code: -32601, message: 'Unsupported member request' } }
                : { id, result: reply },
            )
          }
        } else if (typeof id === 'number') {
          const request = this.pending.get(id)
          if (error) request?.reject(new RpcError(error.code, error.message))
          else request?.resolve(result)
        }
      } catch {
        this.stop(new Error('Invalid Codex App Server response'))
      }
    })
  }

  private send(body: object) {
    if (this.stopped) throw this.stopped
    this.child.stdin.write(JSON.stringify(body) + '\n')
  }
  private stop(error: Error) {
    if (this.stopped) return
    this.stopped = error
    for (const request of this.pending.values()) request.reject(error)
    this.disconnected(error)
  }
  async initialize() {
    await this.request('initialize', {
      clientInfo: { name: 'teamwork', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    })
    this.send({ method: 'initialized' })
  }
  async request(method: string, params: object, timeout = 30000, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const id = ++this.seq
    const request = Promise.withResolvers<unknown>()
    this.pending.set(id, request)
    const cancel = () => request.reject(signal?.reason)
    signal?.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(
      () => request.reject(new Error('Codex timed out during ' + method)),
      timeout,
    )
    try {
      this.send({ id, method, params })
      return await request.promise
    } finally {
      signal?.removeEventListener('abort', cancel)
      clearTimeout(timer)
      this.pending.delete(id)
    }
  }
  close() {
    this.closing ??= this.shutdown()
    return this.closing
  }
  private async shutdown() {
    this.stop(new Error('Codex App Server closed'))
    this.child.stdin.end()
    const terminate = setTimeout(() => this.child.kill('SIGTERM'), 1000)
    const kill = setTimeout(() => this.child.kill('SIGKILL'), 3000)
    try {
      await this.exited
    } finally {
      clearTimeout(terminate)
      clearTimeout(kill)
    }
  }
}
