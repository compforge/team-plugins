import { createHash } from 'node:crypto'
import type { RoleConfig, Playbook } from '../loader/index.js'

export type Trigger =
  | { kind: 'assignment' }
  | { kind: 'heartbeat'; postIds: string[] }
  | { kind: 'direct'; postId: string; by: string; topic: string }
  | { kind: 'subscription'; postId: string; by: string; topic: string }
  | { kind: 'answer'; questionId: string }

export interface Participant extends RoleConfig {
  id: string
  name?: string
  role?: string
  subscribe: string[]
}

export type FaultReason = 'disconnected' | 'pickup-timeout' | 'stalled'

export type Observation =
  | {
      type: 'playbook.activated'
      playbook: string
      specHash: string
      files?: Playbook['files']
      roles: Participant[]
      maxMembers?: number
    }
  | { type: 'board.goal_completed'; role: 'main'; index: number }
  | { type: 'board.goal_added'; role: 'main'; input?: string }
  | { type: 'playbook.closed'; reason: string }
  | { type: 'user.input'; input?: string }
  | {
      type: 'leader.action'
      action: 'message' | 'followup' | 'interrupt'
      role: string
      batchId?: string
    }
  | {
      type: 'board.published'
      role: string
      kind: 'progress' | 'collaboration'
      postId: string
      asRole?: string
      topic: string
      input?: unknown
      subscribers: string[]
      batchId?: string
    }
  | {
      type: 'board.read'
      role: string
      via: 'members' | 'goals' | 'read' | 'list' | 'search'
      postIds: string[]
      batchId?: string
    }
  | { type: 'member.created'; role: string; name?: string; definition: string; first?: boolean }
  | { type: 'member.bound'; role: string; backend: string; session?: string }
  | { type: 'member.released'; role: string; session: string }
  | { type: 'member.faulted'; role: string; faultId: string; reason: FaultReason; batchId?: string }
  | { type: 'member.recovered'; role: string; faultId: string }
  | { type: 'main.cover'; role: string; reason?: string }
  | { type: 'member.heartbeat'; role: string; batchId?: string }
  | { type: 'member.progress'; role: string; batchId: string }
  | { type: 'member.queued'; role: string; queueId: string; trigger: Trigger }
  | { type: 'member.dispatched' | 'member.steered'; role: string; batchId: string; queueIds: string[] }
  | {
      type: 'member.received' | 'member.completed' | 'member.failed'
      role: string
      batchId: string
      detail?: string
    }
  | { type: 'question.raised' | 'question.answered'; role: string; questionId: string; detail?: string }
  | {
      type: 'loop.warning' | 'loop.paused' | 'loop.resumed' | 'loop.stopped'
      loopId: string
      from: string
      to: string
      topic: string
      postId: string
      repetitions: number
      depth: number
    }

// Older journals recorded a snapshot each time the Leader replaced the goals.
type GoalSnapshot = { type: 'board.goals'; role: 'leader'; input?: string[] }
export type PlaybookEvent = (Observation | GoalSnapshot) & {
  time: string
  activationId: string
  id: string
}

/**
 * @spec Record only the logical path and winning layer of each effective file.
 * @why Physical roots and file contents can expose private workspace data in the journal.
 * @link docs/observation.md#event-contract
 */
export function activationEvent(playbook: Playbook): Observation {
  const roles = [playbook.leader, ...playbook.roles.values()]
  const definition = roles.map(
    ({ id, description, instructions, skills, subscribe, config, writers }) => ({
      id,
      description,
      instructions,
      skills,
      subscribe,
      config,
      tools: [...writers.values()].map(({ name, topic, description, input }) => ({
        name,
        topic,
        description,
        input,
      })),
    }),
  )
  const specHash = createHash('sha256')
    .update(JSON.stringify([playbook.authority, definition]))
    .update(JSON.stringify(playbook.config))
    .digest('hex')
  return {
    type: 'playbook.activated',
    playbook: playbook.name,
    specHash,
    files: playbook.files.map(({ path, source, layer }) => ({ path, source, layer })),
    maxMembers: playbook.config.maxMembers,
    roles: roles.map(({ id, subscribe, config }) => ({
      id: id === 'leader' ? 'main' : id,
      subscribe,
      ...config,
    })),
  }
}
