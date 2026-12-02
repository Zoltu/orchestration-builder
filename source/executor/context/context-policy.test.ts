import { describe, expect, test } from 'bun:test'
import type { ImageAttachment, Message } from '../types.js'
import { compactHistoryForContextBudget, stripReasoning, truncateToolOutput } from './context-policy.js'
import { estimateImageTokens, imageCharEquivalent } from '../images/index.js'

describe('truncateToolOutput', () => {
	test('returns the text unchanged when under the limit', () => {
		const result = truncateToolOutput('hello', 100)
		expect(result).toEqual({ text: 'hello', truncated: false, removedChars: 0 })
	})

	test('returns the text unchanged when exactly at the limit', () => {
		const result = truncateToolOutput('hello', 5)
		expect(result).toEqual({ text: 'hello', truncated: false, removedChars: 0 })
	})

	test('truncates and reports removedChars when over the limit', () => {
		const result = truncateToolOutput('hello world', 5)
		expect(result.truncated).toBe(true)
		expect(result.removedChars).toBe(6)
		expect(result.text.startsWith('hello')).toBe(true)
		expect(result.text.includes('[truncated: 6 chars removed]')).toBe(true)
	})

	test('returns empty text for empty input', () => {
		const result = truncateToolOutput('', 100)
		expect(result).toEqual({ text: '', truncated: false, removedChars: 0 })
	})

	test('treats maxChars=0 as immediate truncation', () => {
		const result = truncateToolOutput('hello', 0)
		expect(result.truncated).toBe(true)
		expect(result.removedChars).toBe(5)
		expect(result.text).toBe('')
	})

	test('treats negative maxChars as immediate truncation', () => {
		const result = truncateToolOutput('hi', -1)
		expect(result.truncated).toBe(true)
		expect(result.removedChars).toBe(2)
	})

	test('empty input with maxChars=0 is not marked as truncated', () => {
		const result = truncateToolOutput('', 0)
		expect(result.truncated).toBe(false)
		expect(result.removedChars).toBe(0)
	})
})

describe('stripReasoning', () => {
	const messages: Message[] = [
		{ role: 'system', content: 'sys', reasoning: null },
		{ role: 'user', content: 'u1' },
		{ role: 'assistant', content: 'a1', reasoning: 'r1' },
		{ role: 'tool', content: 't1', tool_call_id: 'x' },
		{ role: 'assistant', content: 'a2', reasoning: 'r2' },
		{ role: 'assistant', content: 'a3', reasoning: null },
	]

	test('strips reasoning from all messages by default', () => {
		const result = stripReasoning(messages)
		expect(result.every((m) => m.reasoning === undefined || m.reasoning === null)).toBe(true)
	})

	test('strips reasoning only within the given range', () => {
		const result = stripReasoning(messages, 2, 4)
		expect(result[0]?.reasoning).toBeNull()
		expect(result[1]?.reasoning).toBeUndefined()
		expect(result[2]?.reasoning).toBeNull()
		expect(result[3]?.reasoning).toBeUndefined()
		expect(result[4]?.reasoning).toBe('r2')
		expect(result[5]?.reasoning).toBeNull()
	})

	test('leaves the array unchanged when range excludes messages with reasoning', () => {
		const result = stripReasoning(messages, 0, 1)
		expect(result[2]?.reasoning).toBe('r1')
		expect(result[4]?.reasoning).toBe('r2')
	})

	test('does not mutate the original array', () => {
		const original: Message[] = [
			{ role: 'assistant', content: 'a1', reasoning: 'r1' },
		]
		const result = stripReasoning(original)
		expect(original[0]?.reasoning).toBe('r1')
		expect(result[0]?.reasoning).toBeNull()
	})

	test('returns a new array reference', () => {
		const result = stripReasoning(messages)
		expect(result).not.toBe(messages)
	})

	test('leaves messages without reasoning untouched', () => {
		const input: Message[] = [{ role: 'user', content: 'u' }]
		const result = stripReasoning(input)
		expect(result[0]?.reasoning).toBeUndefined()
	})
})

describe('compactHistoryForContextBudget — complete initial history prefix', () => {
	const initialHistory: Message[] = [
		{ role: 'system', content: 'sys' },
		{ role: 'user', content: 'prior task' },
		{ role: 'assistant', content: 'prior result' },
		{ role: 'user', content: 'current context' },
		{ role: 'user', content: 'current task' },
	]

	test('keeps a prefix equal to the initial history length even when it exceeds the target', () => {
		const history: Message[] = [
			...initialHistory,
			{ role: 'assistant', content: 'a'.repeat(4000) },
			{ role: 'user', content: 'b'.repeat(4000) },
			{ role: 'assistant', content: 'recent' },
		]
		const report = compactHistoryForContextBudget(history, { contextWindow: 100, promptTokens: 0, targetFraction: 0.5, protectedPrefixLength: initialHistory.length })
		expect(report.history.slice(0, initialHistory.length)).toEqual(initialHistory)
		expect(report.droppedMessages).toBeGreaterThan(0)
	})

	test('never drops the initial history while later turns remain compactable', () => {
		const history: Message[] = [
			...initialHistory,
			{ role: 'assistant', content: 'old work'.repeat(500) },
			{ role: 'user', content: 'old note'.repeat(500) },
			{ role: 'assistant', content: 'recent' },
		]
		const report = compactHistoryForContextBudget(history, { contextWindow: 500, promptTokens: 0, targetFraction: 0.5, protectedPrefixLength: initialHistory.length })
		expect(report.history.slice(0, initialHistory.length)).toEqual(initialHistory)
		expect(report.droppedMessages).toBeGreaterThan(0)
		expect(report.history.length).toBeLessThan(history.length)
	})

	test('never truncates a tool result inside the protected prefix', () => {
		const prefixToolResult = 'P'.repeat(5000)
		const laterToolResult = 'Q'.repeat(5000)
		const history: Message[] = [
			{ role: 'system', content: 'sys' },
			{ role: 'user', content: 'task' },
			{ role: 'tool', content: prefixToolResult, tool_call_id: 'prefix-1' },
			{ role: 'tool', content: laterToolResult, tool_call_id: 'later-1' },
		]
		const report = compactHistoryForContextBudget(history, { contextWindow: 100, promptTokens: 0, targetFraction: 0.5, protectedPrefixLength: 3 })
		expect(report.truncatedToolMessages).toBeGreaterThan(0)
		expect(definedMessage(report.history, 2).content).toBe(prefixToolResult)
		expect(definedMessage(report.history, 3).content).toContain('[truncated:')
	})
})

function definedMessage(messages: Message[], index: number): Message {
	const message = messages[index]
	if (message === undefined) throw new Error(`expected a message at index ${index}`)
	return message
}

describe('image token estimates', () => {
	const image: ImageAttachment = {
		reference: { sha256: 'a'.repeat(64), mimeType: 'image/png', width: 28, height: 28 },
	}

	test('uses the 28-pixel patch grid and converts tokens to a four-char equivalence', () => {
		expect(estimateImageTokens(28, 28)).toBe(1)
		expect(estimateImageTokens(29, 57)).toBe(2 * 3)
		expect(imageCharEquivalent(56, 28)).toBe(8)
	})

	test('messageChars includes the image char-equivalent in the estimate', () => {
		const history: Message[] = [
			{ role: 'system', content: 'a' },
			{ role: 'user', content: 'b', images: [image] },
		]
		const report = compactHistoryForContextBudget(history, { contextWindow: 1000, promptTokens: 0, targetFraction: 0.5, protectedPrefixLength: 2 })
		// content chars 1 + 1, plus the 28x28 image's 4-char equivalent, at the default 4 chars per token.
		expect(report.estimatedPromptTokens).toBe(2)
	})

	test('truncating a tool result preserves its images', () => {
		const history: Message[] = [
			{ role: 'system', content: 'sys' },
			{ role: 'user', content: 'task' },
			{ role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
			{ role: 'tool', content: 'x'.repeat(10000), tool_call_id: 'c1', images: [image] },
		]
		const report = compactHistoryForContextBudget(history, { contextWindow: 2000, promptTokens: 0, targetFraction: 0.5, protectedPrefixLength: 2 })
		expect(report.truncatedToolMessages).toBeGreaterThan(0)
		const toolMessage = report.history[report.history.length - 1]
		if (toolMessage === undefined) throw new Error('expected the compacted tool message')
		expect(toolMessage.content).toContain('[truncated:')
		expect(toolMessage.images).toEqual([image])
	})

	test('dropping a whole block drops its images with it', () => {
		const history: Message[] = [
			{ role: 'system', content: 'sys' },
			{ role: 'user', content: 'task' },
			{ role: 'assistant', content: 'old '.repeat(1000), images: [image] },
			{ role: 'assistant', content: 'recent' },
		]
		const report = compactHistoryForContextBudget(history, { contextWindow: 100, promptTokens: 0, targetFraction: 0.5, protectedPrefixLength: 2 })
		expect(report.droppedMessages).toBeGreaterThan(0)
		expect(report.history.some((message) => message.images !== undefined)).toBe(false)
	})
})
