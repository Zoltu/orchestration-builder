import { describe, expect, test } from 'bun:test'
import {
	COMPOSE_DRAFT_STORAGE_PREFIX,
	composeDraftMode,
	composeDraftModesEqual,
	createComposeDraftStore,
	createLocalStorageTextStore,
	resolveComposeDraft,
} from './static/ts/compose-draft.js'
import type { ComposeDraft, ComposeDraftMode, ComposeDraftTextStorage, ComposeDraftTextStore } from './static/ts/compose-draft.js'
import { EFFORT_OPTIONS, INVOLVEMENT_OPTIONS, LOG_LEVEL_OPTIONS } from './static/ts/run-levels.js'

function createFakeTextStore(entries: Map<string, string>): ComposeDraftTextStore {
	return {
		readText: (key) => entries.get(key) ?? null,
		writeText: (key, text) => {
			entries.set(key, text)
		},
		removeText: (key) => {
			entries.delete(key)
		},
	}
}

function createFakeStorage(entries: Map<string, string>): ComposeDraftTextStorage {
	return {
		getItem: (key) => entries.get(key) ?? null,
		setItem: (key, value) => {
			entries.set(key, value)
		},
		removeItem: (key) => {
			entries.delete(key)
		},
	}
}

function createReadThrowingStorage(entries: Map<string, string>): ComposeDraftTextStorage {
	return {
		getItem: () => {
			throw new Error('storage read is blocked')
		},
		setItem: (key, value) => {
			entries.set(key, value)
		},
		removeItem: (key) => {
			entries.delete(key)
		},
	}
}

function createThrowingStorage(): ComposeDraftTextStorage {
	return {
		getItem: () => {
			throw new Error('storage is blocked')
		},
		setItem: () => {
			throw new Error('storage quota exceeded')
		},
		removeItem: () => {
			throw new Error('storage is blocked')
		},
	}
}

describe('composeDraftMode', () => {
	test('derives add when neither anchored context is present', () => {
		expect(composeDraftMode(null, null)).toEqual({ kind: 'add' })
	})

	test('derives continue from a continuation run id', () => {
		expect(composeDraftMode(null, 'run-1')).toEqual({ kind: 'continue', runId: 'run-1' })
	})

	test('derives resume from a resuming run id', () => {
		expect(composeDraftMode('run-1', null)).toEqual({ kind: 'resume', runId: 'run-1' })
	})

	test('lets resume win when both anchored contexts are present', () => {
		expect(composeDraftMode('run-resume', 'run-continue')).toEqual({ kind: 'resume', runId: 'run-resume' })
	})
})

describe('composeDraftModesEqual', () => {
	test('treats two add modes as equal', () => {
		expect(composeDraftModesEqual({ kind: 'add' }, { kind: 'add' })).toBe(true)
	})

	test('compares continue modes by run id', () => {
		expect(composeDraftModesEqual({ kind: 'continue', runId: 'run-1' }, { kind: 'continue', runId: 'run-1' })).toBe(true)
		expect(composeDraftModesEqual({ kind: 'continue', runId: 'run-1' }, { kind: 'continue', runId: 'run-2' })).toBe(false)
	})

	test('compares resume modes by run id', () => {
		expect(composeDraftModesEqual({ kind: 'resume', runId: 'run-1' }, { kind: 'resume', runId: 'run-1' })).toBe(true)
		expect(composeDraftModesEqual({ kind: 'resume', runId: 'run-1' }, { kind: 'resume', runId: 'run-2' })).toBe(false)
	})

	test('never equates modes of different kinds, even for the same run id', () => {
		expect(composeDraftModesEqual({ kind: 'add' }, { kind: 'continue', runId: 'run-1' })).toBe(false)
		expect(composeDraftModesEqual({ kind: 'continue', runId: 'run-1' }, { kind: 'resume', runId: 'run-1' })).toBe(false)
		expect(composeDraftModesEqual({ kind: 'resume', runId: 'run-1' }, { kind: 'add' })).toBe(false)
	})
})

describe('resolveComposeDraft', () => {
	const current: ComposeDraft = { task: 'current task', effort: 'standard', involvement: 'early-engagement', logLevel: 'full' }

	test('resolves a null draft to an empty task with the current levels', () => {
		expect(resolveComposeDraft(null, current)).toEqual({ task: '', effort: 'standard', involvement: 'early-engagement', logLevel: 'full' })
	})

	test('keeps the current level for each null draft level', () => {
		const draft: ComposeDraft = { task: 'draft task', effort: null, involvement: null, logLevel: null }
		expect(resolveComposeDraft(draft, current)).toEqual({ task: 'draft task', effort: 'standard', involvement: 'early-engagement', logLevel: 'full' })
	})

	test('takes each non-null draft level over the current one', () => {
		const draft: ComposeDraft = { task: 'draft task', effort: 'quick', involvement: 'collaborative', logLevel: 'standard' }
		expect(resolveComposeDraft(draft, current)).toEqual({ task: 'draft task', effort: 'quick', involvement: 'collaborative', logLevel: 'standard' })
	})

	test('mixes draft and current levels field by field', () => {
		const draft: ComposeDraft = { task: 'draft task', effort: 'quick', involvement: null, logLevel: 'standard' }
		expect(resolveComposeDraft(draft, current)).toEqual({ task: 'draft task', effort: 'quick', involvement: 'early-engagement', logLevel: 'standard' })
	})
})

describe('createComposeDraftStore', () => {
	test('saves and loads under the mode-specific key', () => {
		const entries = new Map<string, string>()
		const store = createComposeDraftStore({ textStore: createFakeTextStore(entries) })
		const draft: ComposeDraft = { task: 'Ship it.', effort: 'thorough', involvement: 'collaborative', logLevel: 'standard' }
		store.save({ kind: 'add' }, draft)
		expect(entries.has('add')).toBe(true)
		expect(store.load({ kind: 'add' })).toEqual(draft)
	})

	test('round-trips every valid level value', () => {
		const store = createComposeDraftStore({ textStore: createFakeTextStore(new Map()) })
		for (const effort of EFFORT_OPTIONS) {
			for (const involvement of INVOLVEMENT_OPTIONS) {
				for (const logLevel of LOG_LEVEL_OPTIONS) {
					const draft: ComposeDraft = { task: 'Ship the export.', effort: effort.value, involvement: involvement.value, logLevel: logLevel.value }
					store.save({ kind: 'add' }, draft)
					expect(store.load({ kind: 'add' })).toEqual(draft)
				}
			}
		}
	})

	test('writes a versioned record that the store reads back', () => {
		const entries = new Map<string, string>()
		const store = createComposeDraftStore({ textStore: createFakeTextStore(entries) })
		store.save({ kind: 'add' }, { task: '', effort: null, involvement: null, logLevel: null })
		const raw = entries.get('add')
		expect(typeof raw).toBe('string')
		expect(JSON.parse(raw ?? '')).toEqual({ version: 1, task: '', effort: null, involvement: null, logLevel: null })
	})

	test('treats absent and malformed stored text as absent', () => {
		const malformed = [
			'',
			'not json',
			'null',
			'[]',
			'42',
			JSON.stringify({ task: 'Ship it.' }),
			JSON.stringify({ version: 2, task: 'Ship it.' }),
			JSON.stringify({ version: 1 }),
			JSON.stringify({ version: 1, task: null }),
			JSON.stringify({ version: 1, task: 3 }),
		]
		for (const raw of malformed) {
			const store = createComposeDraftStore({ textStore: createFakeTextStore(new Map([['add', raw]])) })
			expect(store.load({ kind: 'add' })).toBeNull()
		}
	})

	test('rejects invalid non-null levels', () => {
		const base = { version: 1, task: 'Ship it.' }
		const invalid = [
			{ ...base, effort: 'Quick' },
			{ ...base, involvement: 'sometimes' },
			{ ...base, logLevel: 'Full' },
			{ ...base, effort: 1 },
		]
		for (const record of invalid) {
			const store = createComposeDraftStore({ textStore: createFakeTextStore(new Map([['add', JSON.stringify(record)]])) })
			expect(store.load({ kind: 'add' })).toBeNull()
		}
	})

	test('accepts missing level fields as null and ignores extra fields', () => {
		const missingRaw = JSON.stringify({ version: 1, task: 'Ship it.' })
		const missing = createComposeDraftStore({ textStore: createFakeTextStore(new Map([['add', missingRaw]])) })
		expect(missing.load({ kind: 'add' })).toEqual({ task: 'Ship it.', effort: null, involvement: null, logLevel: null })
		const extraRaw = JSON.stringify({ version: 1, task: 'Ship it.', effort: 'quick', involvement: 'autonomous', logLevel: 'standard', extra: { ignored: true } })
		const extra = createComposeDraftStore({ textStore: createFakeTextStore(new Map([['add', extraRaw]])) })
		expect(extra.load({ kind: 'add' })).toEqual({ task: 'Ship it.', effort: 'quick', involvement: 'autonomous', logLevel: 'standard' })
	})

	test('keeps add, continue, and resume drafts isolated and clears only the chosen mode', () => {
		const entries = new Map<string, string>()
		const store = createComposeDraftStore({ textStore: createFakeTextStore(entries) })
		const addMode: ComposeDraftMode = { kind: 'add' }
		const continueMode: ComposeDraftMode = { kind: 'continue', runId: 'run-1' }
		const resumeMode: ComposeDraftMode = { kind: 'resume', runId: 'run-1' }
		const addDraft: ComposeDraft = { task: 'Add a feature.', effort: 'quick', involvement: null, logLevel: null }
		const continueDraft: ComposeDraft = { task: 'Continue the run.', effort: 'standard', involvement: 'early-engagement', logLevel: 'full' }
		const resumeDraft: ComposeDraft = { task: 'Resume with a note.', effort: null, involvement: 'collaborative', logLevel: 'standard' }
		store.save(addMode, addDraft)
		store.save(continueMode, continueDraft)
		store.save(resumeMode, resumeDraft)
		expect(store.load(addMode)).toEqual(addDraft)
		expect(store.load(continueMode)).toEqual(continueDraft)
		expect(store.load(resumeMode)).toEqual(resumeDraft)

		store.clear(continueMode)
		expect(store.load(continueMode)).toBeNull()
		expect(store.load(addMode)).toEqual(addDraft)
		expect(store.load(resumeMode)).toEqual(resumeDraft)
		expect(entries.has('resume:run-1')).toBe(true)
	})

	test('gives two run ids distinct continue and resume keys', () => {
		const entries = new Map<string, string>()
		const store = createComposeDraftStore({ textStore: createFakeTextStore(entries) })
		store.save({ kind: 'continue', runId: 'run-1' }, { task: 'first', effort: null, involvement: null, logLevel: null })
		store.save({ kind: 'continue', runId: 'run-2' }, { task: 'second', effort: null, involvement: null, logLevel: null })
		store.save({ kind: 'resume', runId: 'run-1' }, { task: 'third', effort: null, involvement: null, logLevel: null })
		store.save({ kind: 'resume', runId: 'run-2' }, { task: 'fourth', effort: null, involvement: null, logLevel: null })
		expect(entries.has('continue:run-1')).toBe(true)
		expect(entries.has('continue:run-2')).toBe(true)
		expect(entries.has('resume:run-1')).toBe(true)
		expect(entries.has('resume:run-2')).toBe(true)
		expect(store.load({ kind: 'continue', runId: 'run-1' })?.task).toBe('first')
		expect(store.load({ kind: 'continue', runId: 'run-2' })?.task).toBe('second')
		expect(store.load({ kind: 'resume', runId: 'run-1' })?.task).toBe('third')
		expect(store.load({ kind: 'resume', runId: 'run-2' })?.task).toBe('fourth')
	})

	test('URL-encodes run ids so separators and spaces cannot collide with the prefix', () => {
		const entries = new Map<string, string>()
		const runId = 'run 1/2?x=y&z:extra'
		const store = createComposeDraftStore({ textStore: createLocalStorageTextStore(createFakeStorage(entries), COMPOSE_DRAFT_STORAGE_PREFIX) })
		store.save({ kind: 'continue', runId }, { task: 'continue', effort: null, involvement: null, logLevel: null })
		store.save({ kind: 'resume', runId }, { task: 'resume', effort: null, involvement: null, logLevel: null })
		expect(entries.has(`${COMPOSE_DRAFT_STORAGE_PREFIX}continue:${encodeURIComponent(runId)}`)).toBe(true)
		expect(entries.has(`${COMPOSE_DRAFT_STORAGE_PREFIX}resume:${encodeURIComponent(runId)}`)).toBe(true)
		expect(store.load({ kind: 'continue', runId })?.task).toBe('continue')
		expect(store.load({ kind: 'resume', runId })?.task).toBe('resume')
	})
})

describe('createLocalStorageTextStore', () => {
	test('exposes a namespaced storage prefix', () => {
		expect(COMPOSE_DRAFT_STORAGE_PREFIX).toBe('adaptive-orchestrator:compose-draft:v1:')
	})

	test('prefixes every key and removes through the same prefix', () => {
		const entries = new Map<string, string>()
		const textStore = createLocalStorageTextStore(createFakeStorage(entries), 'prefix:')
		textStore.writeText('add', 'value')
		expect(entries.get('prefix:add')).toBe('value')
		expect(textStore.readText('add')).toBe('value')
		textStore.removeText('add')
		expect(entries.has('prefix:add')).toBe(false)
	})

	test('is a no-op when storage is absent', () => {
		const textStore = createLocalStorageTextStore(null, 'prefix:')
		expect(textStore.readText('add')).toBeNull()
		expect(() => textStore.writeText('add', 'value')).not.toThrow()
		expect(() => textStore.removeText('add')).not.toThrow()
	})

	test('isolates operations so a throwing read leaves writes and removes working', () => {
		const entries = new Map<string, string>()
		const textStore = createLocalStorageTextStore(createReadThrowingStorage(entries), 'prefix:')
		expect(textStore.readText('add')).toBeNull()
		expect(() => textStore.writeText('add', 'value')).not.toThrow()
		expect(entries.get('prefix:add')).toBe('value')
		expect(() => textStore.removeText('add')).not.toThrow()
		expect(entries.has('prefix:add')).toBe(false)
	})

	test('treats a throwing storage as best-effort failure', () => {
		const textStore = createLocalStorageTextStore(createThrowingStorage(), 'prefix:')
		expect(textStore.readText('add')).toBeNull()
		expect(() => textStore.writeText('add', 'value')).not.toThrow()
		expect(() => textStore.removeText('add')).not.toThrow()
	})
})
