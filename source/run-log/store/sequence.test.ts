import { describe, expect, test } from 'bun:test'
import { createSeqAllocatorRegistry } from './sequence.js'

describe('shared run sequence allocator', () => {
	test('independent appenders for one run allocate unique consecutive seq values', () => {
		const allocate = createSeqAllocatorRegistry(() => 10)
		const runDir = '/runs/run-20260101-000000'
		const firstAppender = () => allocate(runDir)
		const secondAppender = () => allocate(runDir)
		const allocated = [firstAppender(), secondAppender(), firstAppender(), secondAppender()]
		expect(allocated).toEqual([10, 11, 12, 13])
		expect(new Set(allocated).size).toBe(allocated.length)
	})

	test('different runs have independent counters', () => {
		const allocate = createSeqAllocatorRegistry(() => 0)
		expect(allocate('/runs/a')).toBe(0)
		expect(allocate('/runs/b')).toBe(0)
		expect(allocate('/runs/a')).toBe(1)
	})
})
