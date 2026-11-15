import { isMessage } from './message-validation.js'
import { classifyVersion, ROOT_SNAPSHOT_FORMAT_VERSION } from './orchestration-version.js'
import type { Message } from './types.js'
import { isObject, isString } from './validation.js'
import { stripReasoning } from './context/context-policy.js'

export interface RootSnapshotInput {
	roleName: string
	task: string
	finishedAt: string
	history: Message[]
}

export interface RootSnapshot extends RootSnapshotInput {
	version: typeof ROOT_SNAPSHOT_FORMAT_VERSION
	runId: string
}

export interface RootSnapshotStore {
	read(): RootSnapshot | null
	write(input: RootSnapshotInput): void
}

export type ReadPriorRootSnapshot = (runId: string) => RootSnapshot | null

export function isRootSnapshot(value: unknown): value is RootSnapshot {
	if (!isObject(value)) return false
	if (classifyVersion(value, ROOT_SNAPSHOT_FORMAT_VERSION) !== 'current') return false
	if (!isString(value.runId)) return false
	if (!isString(value.roleName)) return false
	if (!isString(value.task)) return false
	if (!isString(value.finishedAt)) return false
	if (!Array.isArray(value.history) || value.history.length === 0) return false
	if (!value.history.every(isMessage)) return false
	if (value.history.some((message) => message.role === 'system')) return false
	return value.history[0]?.role === 'user'
}

// The conversation a continuation replays: the finished run's history without its system prompt and without its current-context message, with reasoning stripped. The context message is identified by its recorded index rather than by content so a legitimate user turn that happens to carry the same heading is not lost.
export function buildRootConversation(history: Message[], contextMessageIndex: number | undefined): Message[] {
	if (history[0]?.role !== 'system') throw new Error('buildRootConversation: history must start with the system message')
	if (contextMessageIndex !== undefined && (contextMessageIndex < 1 || contextMessageIndex >= history.length)) {
		throw new Error(`buildRootConversation: context message index ${contextMessageIndex} is outside the history`)
	}
	return stripReasoning(history.filter((_, index) => index !== 0 && index !== contextMessageIndex))
}
