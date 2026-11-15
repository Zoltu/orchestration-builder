import { describe, expect, test } from 'bun:test'

import { buildRootConversation, isRootSnapshot, type RootSnapshot } from './root-snapshot.ts'
import type { Message } from './types.ts'

function validSnapshot(): RootSnapshot {
	return {
		version: 1,
		runId: 'run-20260101-000000',
		roleName: 'main',
		task: 'do it',
		finishedAt: '2026-01-01T00:00:00.000Z',
		history: [
			{ role: 'user', content: 'do it' },
			{ role: 'assistant', content: 'done' },
		],
	}
}

describe('isRootSnapshot', () => {
	test('accepts a well-formed snapshot and round-trips it through JSON', () => {
		expect(isRootSnapshot(validSnapshot())).toBe(true)
		const copy: unknown = JSON.parse(JSON.stringify(validSnapshot()))
		expect(isRootSnapshot(copy)).toBe(true)
	})

	test('rejects wrong versions, missing fields, empty history, and malformed messages', () => {
		expect(isRootSnapshot(null)).toBe(false)
		expect(isRootSnapshot('snapshot')).toBe(false)
		expect(isRootSnapshot({ ...validSnapshot(), version: 2 })).toBe(false)
		expect(isRootSnapshot({ ...validSnapshot(), version: 0 })).toBe(false)
		expect(isRootSnapshot({ ...validSnapshot(), version: 1.5 })).toBe(false)
		expect(isRootSnapshot({ ...validSnapshot(), runId: 7 })).toBe(false)
		expect(isRootSnapshot({ ...validSnapshot(), roleName: undefined })).toBe(false)
		expect(isRootSnapshot({ ...validSnapshot(), task: null })).toBe(false)
		expect(isRootSnapshot({ ...validSnapshot(), finishedAt: 4 })).toBe(false)
		expect(isRootSnapshot({ ...validSnapshot(), history: [] })).toBe(false)
		expect(isRootSnapshot({ ...validSnapshot(), history: 'nope' })).toBe(false)
		expect(isRootSnapshot({ ...validSnapshot(), history: [{ role: 'ghost', content: 'x' }] })).toBe(false)
	})

	test('rejects a history with a system message or a first message that is not the user', () => {
		expect(isRootSnapshot({ ...validSnapshot(), history: [{ role: 'system', content: 'p' }, { role: 'user', content: 'u' }] })).toBe(false)
		expect(isRootSnapshot({ ...validSnapshot(), history: [{ role: 'assistant', content: 'a' }] })).toBe(false)
		expect(isRootSnapshot({ ...validSnapshot(), history: [{ role: 'user', content: 'u' }, { role: 'system', content: 'p' }] })).toBe(false)
	})
})

describe('buildRootConversation', () => {
	test('removes the system message and the recorded context message while preserving order', () => {
		const history: Message[] = [
			{ role: 'system', content: 'sys' },
			{ role: 'user', content: 'task' },
			{ role: 'assistant', content: 'work' },
			{ role: 'user', content: 'current context' },
			{ role: 'assistant', content: 'result' },
		]
		expect(buildRootConversation(history, 3)).toEqual([
			{ role: 'user', content: 'task' },
			{ role: 'assistant', content: 'work' },
			{ role: 'assistant', content: 'result' },
		])
	})

	test('removes only the system message when there is no context message', () => {
		const history: Message[] = [
			{ role: 'system', content: 'sys' },
			{ role: 'user', content: 'task' },
			{ role: 'assistant', content: 'result' },
		]
		expect(buildRootConversation(history, undefined)).toEqual([
			{ role: 'user', content: 'task' },
			{ role: 'assistant', content: 'result' },
		])
	})

	test('strips reasoning from every replayed message', () => {
		const history: Message[] = [
			{ role: 'system', content: 'sys', reasoning: 'system reasoning' },
			{ role: 'user', content: 'task' },
			{ role: 'assistant', content: 'work', reasoning: 'assistant reasoning' },
			{ role: 'user', content: 'current context' },
			{ role: 'assistant', content: 'result', reasoning: 'result reasoning' },
		]
		const result = buildRootConversation(history, 3)
		expect(result.every((message) => message.reasoning === undefined || message.reasoning === null)).toBe(true)
	})

	test('does not mutate the input history', () => {
		const history: Message[] = [
			{ role: 'system', content: 'sys' },
			{ role: 'user', content: 'task' },
			{ role: 'assistant', content: 'result', reasoning: 'kept in the source' },
		]
		buildRootConversation(history, undefined)
		expect(history[2]?.reasoning).toBe('kept in the source')
	})

	test('throws when the history does not start with the system message', () => {
		expect(() => buildRootConversation([{ role: 'user', content: 'task' }], undefined)).toThrow('system message')
		expect(() => buildRootConversation([], undefined)).toThrow('system message')
	})

	test('throws when the context index is outside the history', () => {
		const history: Message[] = [
			{ role: 'system', content: 'sys' },
			{ role: 'user', content: 'task' },
		]
		expect(() => buildRootConversation(history, 0)).toThrow('outside the history')
		expect(() => buildRootConversation(history, -1)).toThrow('outside the history')
		expect(() => buildRootConversation(history, 2)).toThrow('outside the history')
	})
})
