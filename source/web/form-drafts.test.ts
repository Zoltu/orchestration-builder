import { describe, expect, test } from 'bun:test'
import {
	FORM_DRAFT_STORAGE_PREFIX,
	LEGACY_FORM_DRAFT_STORAGE_PREFIXES,
	composeDraftMode,
	composeDraftModesEqual,
	createDraftStore,
	createLocalStorageTextStore,
	resolveComposeDraft,
} from './static/ts/form-drafts.js'
import type { ComposeDraft, ComposeDraftMode, DraftTextStorage, DraftTextStore } from './static/ts/form-drafts.js'
import { EFFORT_OPTIONS, INVOLVEMENT_OPTIONS, LOG_LEVEL_OPTIONS } from './static/ts/run-levels.js'

const ADD_MODE: ComposeDraftMode = { kind: 'add' }

function continueMode(runId: string): ComposeDraftMode {
	return { kind: 'continue', runId }
}

function resumeMode(runId: string): ComposeDraftMode {
	return { kind: 'resume', runId }
}

function composeDraft(task: string): ComposeDraft {
	return { task, effort: null, involvement: null, logLevel: null }
}

function createFakeTextStore(entries: Map<string, string>): DraftTextStore {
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

function createFakeStorage(entries: Map<string, string>): DraftTextStorage {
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

function createReadThrowingStorage(entries: Map<string, string>): DraftTextStorage {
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

function createThrowingStorage(): DraftTextStorage {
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

function createStore(entries: Map<string, string>) {
	return createDraftStore({ textStore: createFakeTextStore(entries) })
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

describe('compose draft keying', () => {
	test('gives add, continue, and resume one key each', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveCompose(ADD_MODE, composeDraft('add task'))
		store.saveCompose(continueMode('run-1'), composeDraft('continue task'))
		store.saveCompose(resumeMode('run-1'), composeDraft('resume task'))
		expect([...entries.keys()].sort()).toEqual(['add', 'continue', 'resume'])
	})

	test('a second continue run overwrites the first and the old run no longer loads', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveCompose(continueMode('run-1'), composeDraft('first run'))
		store.saveCompose(continueMode('run-2'), composeDraft('second run'))
		expect(entries.size).toBe(1)
		expect(store.loadCompose(continueMode('run-1'))).toBeNull()
		expect(store.loadCompose(continueMode('run-2'))?.task).toBe('second run')
	})

	test('keeps resume independent of continue', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveCompose(continueMode('run-1'), composeDraft('continue task'))
		store.saveCompose(resumeMode('run-2'), composeDraft('resume task'))
		expect(store.loadCompose(continueMode('run-1'))?.task).toBe('continue task')
		expect(store.loadCompose(resumeMode('run-2'))?.task).toBe('resume task')
		expect(store.loadCompose(resumeMode('run-1'))).toBeNull()
		expect(store.loadCompose(continueMode('run-2'))).toBeNull()
	})

	test('keeps add independent of the anchored modes', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveCompose(ADD_MODE, composeDraft('add task'))
		store.saveCompose(continueMode('run-1'), composeDraft('continue task'))
		store.saveCompose(resumeMode('run-1'), composeDraft('resume task'))
		store.saveCompose(continueMode('run-2'), composeDraft('new continue task'))
		store.saveCompose(resumeMode('run-2'), composeDraft('new resume task'))
		expect(store.loadCompose(ADD_MODE)?.task).toBe('add task')
	})
})

describe('compose draft target-aware clearing', () => {
	test('clearing an old continue run leaves the newer run draft intact', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveCompose(continueMode('run-1'), composeDraft('first run'))
		store.saveCompose(continueMode('run-2'), composeDraft('second run'))
		store.clearCompose(continueMode('run-1'))
		expect(store.loadCompose(continueMode('run-2'))?.task).toBe('second run')
		expect(entries.has('continue')).toBe(true)
	})

	test('clearing the newer run removes the entry', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveCompose(continueMode('run-1'), composeDraft('first run'))
		store.saveCompose(continueMode('run-2'), composeDraft('second run'))
		store.clearCompose(continueMode('run-2'))
		expect(store.loadCompose(continueMode('run-2'))).toBeNull()
		expect(entries.has('continue')).toBe(false)
	})

	test('leaves an absent or corrupt entry alone without touching another type', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.clearCompose(ADD_MODE)
		expect(entries.size).toBe(0)
		store.saveCompose(continueMode('run-1'), composeDraft('continue task'))
		entries.set('add', 'not json')
		store.clearCompose(ADD_MODE)
		expect(entries.has('add')).toBe(true)
		expect(store.loadCompose(continueMode('run-1'))?.task).toBe('continue task')
	})

	test('rejects a non-add mode with an empty run id', () => {
		const store = createStore(new Map())
		expect(() => store.loadCompose(continueMode(''))).toThrow()
		expect(() => store.saveCompose(continueMode(''), composeDraft('task'))).toThrow()
		expect(() => store.clearCompose(resumeMode(''))).toThrow()
	})

	test('a transient read failure does not delete a valid compose draft', () => {
		const entries = new Map<string, string>()
		const store = createDraftStore({ textStore: createLocalStorageTextStore(createReadThrowingStorage(entries), FORM_DRAFT_STORAGE_PREFIX) })
		store.saveCompose(ADD_MODE, composeDraft('add task'))
		const key = `${FORM_DRAFT_STORAGE_PREFIX}add`
		expect(entries.has(key)).toBe(true)
		store.clearCompose(ADD_MODE)
		expect(entries.has(key)).toBe(true)
	})
})

describe('compose draft empty gating', () => {
	test('does not write a blank task', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveCompose(ADD_MODE, composeDraft(''))
		expect(entries.size).toBe(0)
	})

	test('does not write a whitespace-only task', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveCompose(ADD_MODE, composeDraft('   \n\t '))
		expect(entries.size).toBe(0)
	})

	test('a blank task clears the matching target', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveCompose(ADD_MODE, composeDraft('add task'))
		store.saveCompose(continueMode('run-1'), composeDraft('continue task'))
		store.saveCompose(ADD_MODE, composeDraft('   '))
		expect(entries.has('add')).toBe(false)
		expect(store.loadCompose(continueMode('run-1'))?.task).toBe('continue task')
	})

	test('a blank task for another target leaves the stored draft intact', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveCompose(continueMode('run-1'), composeDraft('first run'))
		store.saveCompose(continueMode('run-2'), composeDraft('  '))
		expect(store.loadCompose(continueMode('run-1'))?.task).toBe('first run')
		expect(store.loadCompose(continueMode('run-2'))).toBeNull()
	})

	test('stores a non-empty task with default levels', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		const draft: ComposeDraft = { task: 'Ship it.', effort: null, involvement: null, logLevel: null }
		store.saveCompose(ADD_MODE, draft)
		expect(store.loadCompose(ADD_MODE)).toEqual(draft)
	})

	test('loads a stored blank task as absent', () => {
		const entries = new Map([['add', JSON.stringify({ version: 1, targetRunId: null, task: '   ', effort: null, involvement: null, logLevel: null })]])
		const store = createStore(entries)
		expect(store.loadCompose(ADD_MODE)).toBeNull()
	})

	test('loads a record whose target does not match the add slot as absent', () => {
		const entries = new Map([['add', JSON.stringify({ version: 1, targetRunId: 'run-1', task: 'Ship it.', effort: null, involvement: null, logLevel: null })]])
		const store = createStore(entries)
		expect(store.loadCompose(ADD_MODE)).toBeNull()
	})
})

describe('answer drafts', () => {
	test('saves and loads by question key', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveAnswer('question-1', 'the answer')
		expect(store.loadAnswer('question-1')).toBe('the answer')
		expect(store.loadAnswer('question-2')).toBeNull()
	})

	test('writes one answer entry carrying the question key', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveAnswer('question-1', 'the answer')
		expect([...entries.keys()]).toEqual(['answer'])
		expect(JSON.parse(entries.get('answer') ?? '')).toEqual({ version: 1, questionKey: 'question-1', text: 'the answer' })
	})

	test('a blank answer clears only a matching question key', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveAnswer('question-1', 'the answer')
		store.saveAnswer('question-2', '   ')
		expect(store.loadAnswer('question-1')).toBe('the answer')
		store.saveAnswer('question-1', '\n\t ')
		expect(store.loadAnswer('question-1')).toBeNull()
		expect(entries.has('answer')).toBe(false)
	})

	test('a new question overwrites the old answer', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveAnswer('question-1', 'first answer')
		store.saveAnswer('question-2', 'second answer')
		expect(entries.size).toBe(1)
		expect(store.loadAnswer('question-1')).toBeNull()
		expect(store.loadAnswer('question-2')).toBe('second answer')
	})

	test('clearing an old question leaves a newer question draft intact', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveAnswer('question-1', 'first answer')
		store.saveAnswer('question-2', 'second answer')
		store.clearAnswer('question-1')
		expect(store.loadAnswer('question-2')).toBe('second answer')
		store.clearAnswer('question-2')
		expect(store.loadAnswer('question-2')).toBeNull()
		expect(entries.has('answer')).toBe(false)
	})

	test('treats absent and malformed stored answers as absent', () => {
		const malformed = [
			'',
			'not json',
			'null',
			'[]',
			'42',
			JSON.stringify({ questionKey: 'question-1', text: 'the answer' }),
			JSON.stringify({ version: 2, questionKey: 'question-1', text: 'the answer' }),
			JSON.stringify({ version: 1, text: 'the answer' }),
			JSON.stringify({ version: 1, questionKey: '', text: 'the answer' }),
			JSON.stringify({ version: 1, questionKey: 3, text: 'the answer' }),
			JSON.stringify({ version: 1, questionKey: 'question-1' }),
			JSON.stringify({ version: 1, questionKey: 'question-1', text: null }),
			JSON.stringify({ version: 1, questionKey: 'question-1', text: 3 }),
		]
		for (const raw of malformed) {
			const store = createStore(new Map([['answer', raw]]))
			expect(store.loadAnswer('question-1')).toBeNull()
		}
	})

	test('loads a stored blank answer as absent', () => {
		const store = createStore(new Map([['answer', JSON.stringify({ version: 1, questionKey: 'question-1', text: '  ' })]]))
		expect(store.loadAnswer('question-1')).toBeNull()
	})

	test('ignores extra fields on a stored answer record', () => {
		const entries = new Map([['answer', JSON.stringify({ version: 1, questionKey: 'question-1', text: 'the answer', extra: { ignored: true } })]])
		const store = createStore(entries)
		expect(store.loadAnswer('question-1')).toBe('the answer')
	})

	test('leaves a corrupt answer entry in place when clearing', () => {
		const entries = new Map([['answer', 'not json']])
		const store = createStore(entries)
		store.clearAnswer('question-1')
		expect(entries.has('answer')).toBe(true)
	})

	test('a transient read failure does not delete a valid answer draft', () => {
		const entries = new Map<string, string>()
		const store = createDraftStore({ textStore: createLocalStorageTextStore(createReadThrowingStorage(entries), FORM_DRAFT_STORAGE_PREFIX) })
		store.saveAnswer('question-1', 'the answer')
		const key = `${FORM_DRAFT_STORAGE_PREFIX}answer`
		expect(entries.has(key)).toBe(true)
		store.clearAnswer('question-1')
		expect(entries.has(key)).toBe(true)
	})
})

describe('createDraftStore compose serialization', () => {
	test('round-trips every valid level value', () => {
		const store = createStore(new Map())
		for (const effort of EFFORT_OPTIONS) {
			for (const involvement of INVOLVEMENT_OPTIONS) {
				for (const logLevel of LOG_LEVEL_OPTIONS) {
					const draft: ComposeDraft = { task: 'Ship the export.', effort: effort.value, involvement: involvement.value, logLevel: logLevel.value }
					store.saveCompose(ADD_MODE, draft)
					expect(store.loadCompose(ADD_MODE)).toEqual(draft)
				}
			}
		}
	})

	test('writes a versioned compose record that the store reads back', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveCompose(ADD_MODE, composeDraft('Ship it.'))
		const raw = entries.get('add')
		expect(typeof raw).toBe('string')
		expect(JSON.parse(raw ?? '')).toEqual({ version: 1, targetRunId: null, task: 'Ship it.', effort: null, involvement: null, logLevel: null })
	})

	test('writes the target run id into continue and resume records', () => {
		const entries = new Map<string, string>()
		const store = createStore(entries)
		store.saveCompose(continueMode('run-1'), composeDraft('continue task'))
		store.saveCompose(resumeMode('run-2'), composeDraft('resume task'))
		expect(JSON.parse(entries.get('continue') ?? '').targetRunId).toBe('run-1')
		expect(JSON.parse(entries.get('resume') ?? '').targetRunId).toBe('run-2')
	})

	test('treats absent and malformed stored text as absent', () => {
		const malformed = [
			'',
			'not json',
			'null',
			'[]',
			'42',
			JSON.stringify({ targetRunId: null, task: 'Ship it.' }),
			JSON.stringify({ version: 2, targetRunId: null, task: 'Ship it.' }),
			JSON.stringify({ version: 1, task: 'Ship it.' }),
			JSON.stringify({ version: 1, targetRunId: undefined, task: 'Ship it.' }),
			JSON.stringify({ version: 1, targetRunId: '', task: 'Ship it.' }),
			JSON.stringify({ version: 1, targetRunId: 3, task: 'Ship it.' }),
			JSON.stringify({ version: 1, targetRunId: null }),
			JSON.stringify({ version: 1, targetRunId: null, task: null }),
			JSON.stringify({ version: 1, targetRunId: null, task: 3 }),
		]
		for (const raw of malformed) {
			const store = createStore(new Map([['add', raw]]))
			expect(store.loadCompose(ADD_MODE)).toBeNull()
		}
	})

	test('rejects invalid non-null levels', () => {
		const base = { version: 1, targetRunId: null, task: 'Ship it.' }
		const invalid = [
			{ ...base, effort: 'Quick' },
			{ ...base, involvement: 'sometimes' },
			{ ...base, logLevel: 'Full' },
			{ ...base, effort: 1 },
		]
		for (const record of invalid) {
			const store = createStore(new Map([['add', JSON.stringify(record)]]))
			expect(store.loadCompose(ADD_MODE)).toBeNull()
		}
	})

	test('accepts missing level fields as null and ignores extra fields', () => {
		const missingRaw = JSON.stringify({ version: 1, targetRunId: null, task: 'Ship it.' })
		const missing = createStore(new Map([['add', missingRaw]]))
		expect(missing.loadCompose(ADD_MODE)).toEqual({ task: 'Ship it.', effort: null, involvement: null, logLevel: null })
		const extraRaw = JSON.stringify({ version: 1, targetRunId: null, task: 'Ship it.', effort: 'quick', involvement: 'autonomous', logLevel: 'standard', extra: { ignored: true } })
		const extra = createStore(new Map([['add', extraRaw]]))
		expect(extra.loadCompose(ADD_MODE)).toEqual({ task: 'Ship it.', effort: 'quick', involvement: 'autonomous', logLevel: 'standard' })
	})
})

describe('createLocalStorageTextStore', () => {
	test('exposes the new storage prefix and the legacy prefix list', () => {
		expect(FORM_DRAFT_STORAGE_PREFIX).toBe('adaptive-orchestrator:form-drafts:v1:')
		expect(LEGACY_FORM_DRAFT_STORAGE_PREFIXES).toEqual(['adaptive-orchestrator:compose-draft:v1:'])
	})

	test('does not read a legacy compose-draft key under the new prefix', () => {
		expect(FORM_DRAFT_STORAGE_PREFIX).not.toBe(LEGACY_FORM_DRAFT_STORAGE_PREFIXES[0])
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

	test('stores compose entries under the bare type key and answers under the answer key', () => {
		const entries = new Map<string, string>()
		const store = createDraftStore({ textStore: createLocalStorageTextStore(createFakeStorage(entries), FORM_DRAFT_STORAGE_PREFIX) })
		store.saveCompose(continueMode('run 1/2?x=y&z:extra'), composeDraft('continue task'))
		store.saveAnswer('question 1/2', 'the answer')
		expect([...entries.keys()].sort()).toEqual([`${FORM_DRAFT_STORAGE_PREFIX}answer`, `${FORM_DRAFT_STORAGE_PREFIX}continue`])
		expect(store.loadCompose(continueMode('run 1/2?x=y&z:extra'))?.task).toBe('continue task')
		expect(store.loadAnswer('question 1/2')).toBe('the answer')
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
