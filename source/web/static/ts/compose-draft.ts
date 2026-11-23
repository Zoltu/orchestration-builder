// The Compose screen's draft persistence: the task text and the three level selections are keyed per form mode so the Add and Continue forms never read each other's draft (nor does a Resume note overwrite the Add draft), and a completed submission clears only its own key. This module is browser-pure and takes its storage through an injected text store so the parsing and keying logic can be tested in memory.
import { isObject } from './guards.js'
import { isEffort, isInvolvement, isLogLevel } from './run-levels.js'
import type { EffortLevel, InvolvementLevel, LogLevel } from './run-levels.js'

export type ComposeDraftMode = { kind: 'add' } | { kind: 'continue'; runId: string } | { kind: 'resume'; runId: string }

export interface ComposeDraft {
	task: string
	effort: EffortLevel | null
	involvement: InvolvementLevel | null
	logLevel: LogLevel | null
}

export const COMPOSE_DRAFT_STORAGE_PREFIX: string = 'adaptive-orchestrator:compose-draft:v1:'

const COMPOSE_DRAFT_VERSION = 1

// Resume wins over continue because the two modes are mutually exclusive in the form; the caller merely states which anchored context is active.
export function composeDraftMode(resumingRunId: string | null, continuationRunId: string | null): ComposeDraftMode {
	if (resumingRunId !== null) return { kind: 'resume', runId: resumingRunId }
	if (continuationRunId !== null) return { kind: 'continue', runId: continuationRunId }
	return { kind: 'add' }
}

// A missing or malformed stored draft resolves to an empty task with the current level selections rather than discarding them, so a storage problem cannot silently reset the operator's picks.
export function resolveComposeDraft(draft: ComposeDraft | null, current: ComposeDraft): ComposeDraft {
	if (draft === null) return { task: '', effort: current.effort, involvement: current.involvement, logLevel: current.logLevel }
	return {
		task: draft.task,
		effort: draft.effort !== null ? draft.effort : current.effort,
		involvement: draft.involvement !== null ? draft.involvement : current.involvement,
		logLevel: draft.logLevel !== null ? draft.logLevel : current.logLevel,
	}
}

export function composeDraftModesEqual(a: ComposeDraftMode, b: ComposeDraftMode): boolean {
	if (a.kind === 'add') return b.kind === 'add'
	if (b.kind === 'add') return false
	return a.kind === b.kind && a.runId === b.runId
}

function composeDraftKey(mode: ComposeDraftMode): string {
	if (mode.kind === 'add') return 'add'
	return `${mode.kind}:${encodeURIComponent(mode.runId)}`
}

export interface ComposeDraftTextStorage {
	getItem(key: string): string | null
	setItem(key: string, value: string): void
	removeItem(key: string): void
}

export interface ComposeDraftTextStore {
	readText(key: string): string | null
	writeText(key: string, text: string): void
	removeText(key: string): void
}

// Storage access throws only in exceptional browser states (blocked third-party storage, a quota/security error) rather than on a checkable condition, so each operation catches it; persistence is best-effort and must never break the form, hence reads degrade to absent and writes/removes silently no-op.
export function createLocalStorageTextStore(storage: ComposeDraftTextStorage | null, keyPrefix: string): ComposeDraftTextStore {
	return {
		readText(key: string): string | null {
			if (storage === null) return null
			try {
				return storage.getItem(keyPrefix + key)
			} catch {
				return null
			}
		},
		writeText(key: string, text: string): void {
			if (storage === null) return
			try {
				storage.setItem(keyPrefix + key, text)
			} catch {
				return
			}
		},
		removeText(key: string): void {
			if (storage === null) return
			try {
				storage.removeItem(keyPrefix + key)
			} catch {
				return
			}
		},
	}
}

function serializeComposeDraft(draft: ComposeDraft): string {
	return JSON.stringify({
		version: COMPOSE_DRAFT_VERSION,
		task: draft.task,
		effort: draft.effort,
		involvement: draft.involvement,
		logLevel: draft.logLevel,
	})
}

function parseComposeDraft(raw: string | null): ComposeDraft | null {
	if (raw === null) return null
	let value: unknown
	try {
		value = JSON.parse(raw)
	} catch {
		return null
	}
	if (!isObject(value)) return null
	if (value.version !== COMPOSE_DRAFT_VERSION) return null
	if (typeof value.task !== 'string') return null
	if (value.effort !== undefined && value.effort !== null && !isEffort(value.effort)) return null
	if (value.involvement !== undefined && value.involvement !== null && !isInvolvement(value.involvement)) return null
	if (value.logLevel !== undefined && value.logLevel !== null && !isLogLevel(value.logLevel)) return null
	return {
		task: value.task,
		effort: isEffort(value.effort) ? value.effort : null,
		involvement: isInvolvement(value.involvement) ? value.involvement : null,
		logLevel: isLogLevel(value.logLevel) ? value.logLevel : null,
	}
}

export interface ComposeDraftStore {
	load(mode: ComposeDraftMode): ComposeDraft | null
	save(mode: ComposeDraftMode, draft: ComposeDraft): void
	clear(mode: ComposeDraftMode): void
}

export function createComposeDraftStore(dependencies: { textStore: ComposeDraftTextStore }): ComposeDraftStore {
	return {
		load(mode: ComposeDraftMode): ComposeDraft | null {
			return parseComposeDraft(dependencies.textStore.readText(composeDraftKey(mode)))
		},
		save(mode: ComposeDraftMode, draft: ComposeDraft): void {
			dependencies.textStore.writeText(composeDraftKey(mode), serializeComposeDraft(draft))
		},
		clear(mode: ComposeDraftMode): void {
			dependencies.textStore.removeText(composeDraftKey(mode))
		},
	}
}
