// The compose and question-answer form drafts, keyed per form type rather than per target so one slot holds each kind: a newer draft of the same type replaces the previous one, while the run id or question key rides inside the stored record so a draft for another target is never returned. This module is browser-pure and takes its storage through an injected text store so the parsing and keying logic can be tested in memory.
import { isObject } from './guards.js'
import { isEffort, isInvolvement, isLogLevel } from './run-levels.js'
import type { EffortLevel, InvolvementLevel, LogLevel } from './run-levels.js'

// A Continue or Resume mode names the run its draft belongs to; the run id must be non-empty, and the store rejects an empty one when it reads, writes, or clears that slot.
export type ComposeDraftMode = { kind: 'add' } | { kind: 'continue'; runId: string } | { kind: 'resume'; runId: string }

export interface ComposeDraft {
	task: string
	effort: EffortLevel | null
	involvement: InvolvementLevel | null
	logLevel: LogLevel | null
}

export const FORM_DRAFT_STORAGE_PREFIX: string = 'adaptive-orchestrator:form-drafts:v1:'

// Keys from the previous per-target layout are unreachable under the new prefix, so the app prunes them once at startup rather than leaving stale drafts in the browser.
export const LEGACY_FORM_DRAFT_STORAGE_PREFIXES: readonly string[] = ['adaptive-orchestrator:compose-draft:v1:']

const FORM_DRAFT_VERSION = 1
const ANSWER_DRAFT_KEY = 'answer'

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
	return mode.kind
}

function composeDraftTargetRunId(mode: ComposeDraftMode): string | null {
	if (mode.kind === 'add') return null
	if (mode.runId === '') throw new Error(`the ${mode.kind} compose draft mode requires a non-empty run id`)
	return mode.runId
}

export interface DraftTextStorage {
	getItem(key: string): string | null
	setItem(key: string, value: string): void
	removeItem(key: string): void
}

export interface DraftTextStore {
	readText(key: string): string | null
	writeText(key: string, text: string): void
	removeText(key: string): void
}

// Storage access throws only in exceptional browser states (blocked third-party storage, a quota/security error) rather than on a checkable condition, so each operation catches it; persistence is best-effort and must never break the form, hence reads degrade to absent and writes/removes silently no-op.
export function createLocalStorageTextStore(storage: DraftTextStorage | null, keyPrefix: string): DraftTextStore {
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

interface StoredComposeDraft {
	targetRunId: string | null
	task: string
	effort: EffortLevel | null
	involvement: InvolvementLevel | null
	logLevel: LogLevel | null
}

function serializeComposeDraft(targetRunId: string | null, draft: ComposeDraft): string {
	return JSON.stringify({
		version: FORM_DRAFT_VERSION,
		targetRunId,
		task: draft.task,
		effort: draft.effort,
		involvement: draft.involvement,
		logLevel: draft.logLevel,
	})
}

function parseStoredComposeDraft(raw: string | null): StoredComposeDraft | null {
	if (raw === null) return null
	let value: unknown
	try {
		value = JSON.parse(raw)
	} catch {
		return null
	}
	if (!isObject(value)) return null
	if (value.version !== FORM_DRAFT_VERSION) return null
	const targetRunId = value.targetRunId
	if (targetRunId !== null) {
		if (typeof targetRunId !== 'string') return null
		if (targetRunId === '') return null
	}
	if (typeof value.task !== 'string') return null
	const effort = value.effort
	if (effort !== undefined && effort !== null && !isEffort(effort)) return null
	const involvement = value.involvement
	if (involvement !== undefined && involvement !== null && !isInvolvement(involvement)) return null
	const logLevel = value.logLevel
	if (logLevel !== undefined && logLevel !== null && !isLogLevel(logLevel)) return null
	return {
		targetRunId,
		task: value.task,
		effort: isEffort(effort) ? effort : null,
		involvement: isInvolvement(involvement) ? involvement : null,
		logLevel: isLogLevel(logLevel) ? logLevel : null,
	}
}

interface StoredAnswerDraft {
	questionKey: string
	text: string
}

function serializeAnswerDraft(questionKey: string, text: string): string {
	return JSON.stringify({
		version: FORM_DRAFT_VERSION,
		questionKey,
		text,
	})
}

function parseStoredAnswerDraft(raw: string | null): StoredAnswerDraft | null {
	if (raw === null) return null
	let value: unknown
	try {
		value = JSON.parse(raw)
	} catch {
		return null
	}
	if (!isObject(value)) return null
	if (value.version !== FORM_DRAFT_VERSION) return null
	if (typeof value.questionKey !== 'string') return null
	if (value.questionKey === '') return null
	if (typeof value.text !== 'string') return null
	return { questionKey: value.questionKey, text: value.text }
}

export interface DraftStore {
	loadCompose(mode: ComposeDraftMode): ComposeDraft | null
	saveCompose(mode: ComposeDraftMode, draft: ComposeDraft): void
	clearCompose(mode: ComposeDraftMode): void
	loadAnswer(questionKey: string): string | null
	saveAnswer(questionKey: string, text: string): void
	clearAnswer(questionKey: string): void
}

export function createDraftStore(dependencies: { textStore: DraftTextStore }): DraftStore {
	// An unparsable or absent compose entry cannot be attributed to a target, so it is left untouched: a transient read failure must never delete a newer valid draft. Only a well-formed entry for the requested target is removed.
	function clearCompose(mode: ComposeDraftMode): void {
		const targetRunId = composeDraftTargetRunId(mode)
		const key = composeDraftKey(mode)
		const stored = parseStoredComposeDraft(dependencies.textStore.readText(key))
		if (stored === null) return
		if (stored.targetRunId === targetRunId) dependencies.textStore.removeText(key)
	}

	// The answer slot mirrors the compose rule: only the entry belonging to the requested question is cleared, so a stale prompt cannot discard a newer draft and an unreadable slot is left in place.
	function clearAnswer(questionKey: string): void {
		const stored = parseStoredAnswerDraft(dependencies.textStore.readText(ANSWER_DRAFT_KEY))
		if (stored === null) return
		if (stored.questionKey === questionKey) dependencies.textStore.removeText(ANSWER_DRAFT_KEY)
	}

	return {
		loadCompose(mode: ComposeDraftMode): ComposeDraft | null {
			const targetRunId = composeDraftTargetRunId(mode)
			const stored = parseStoredComposeDraft(dependencies.textStore.readText(composeDraftKey(mode)))
			if (stored === null) return null
			if (stored.targetRunId !== targetRunId) return null
			if (stored.task.trim() === '') return null
			return {
				task: stored.task,
				effort: stored.effort,
				involvement: stored.involvement,
				logLevel: stored.logLevel,
			}
		},
		saveCompose(mode: ComposeDraftMode, draft: ComposeDraft): void {
			const targetRunId = composeDraftTargetRunId(mode)
			if (draft.task.trim() === '') {
				clearCompose(mode)
				return
			}
			dependencies.textStore.writeText(composeDraftKey(mode), serializeComposeDraft(targetRunId, draft))
		},
		clearCompose,
		loadAnswer(questionKey: string): string | null {
			const stored = parseStoredAnswerDraft(dependencies.textStore.readText(ANSWER_DRAFT_KEY))
			if (stored === null) return null
			if (stored.questionKey !== questionKey) return null
			if (stored.text.trim() === '') return null
			return stored.text
		},
		saveAnswer(questionKey: string, text: string): void {
			if (text.trim() === '') {
				clearAnswer(questionKey)
				return
			}
			dependencies.textStore.writeText(ANSWER_DRAFT_KEY, serializeAnswerDraft(questionKey, text))
		},
		clearAnswer,
	}
}
