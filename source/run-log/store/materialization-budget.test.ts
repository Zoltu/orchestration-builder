import { describe, expect, test } from 'bun:test'
import { createMaterializationBudget } from './materialization-budget.js'
import { BODY_OMITTED_PLACEHOLDER } from './event-bodies.js'

const REF_A = `sha256:${'a'.repeat(64)}`
const REF_B = `sha256:${'b'.repeat(64)}`

describe('createMaterializationBudget', () => {
	test('deduplicates identical refs and stops reading once the byte budget is exhausted', () => {
		const reads: string[] = []
		const store = {
			size: () => 3,
			readWithSize: (ref: string) => {
				reads.push(ref)
				return { value: { ref }, bytes: 3 }
			},
		}
		const budget = createMaterializationBudget(store, 4)
		expect(budget.read(REF_A)).toEqual({ ref: REF_A })
		expect(budget.read(REF_A)).toEqual({ ref: REF_A })
		expect(budget.read(REF_B)).toBe(BODY_OMITTED_PLACEHOLDER)
		expect(reads).toEqual([REF_A])
		expect(budget.usedBytes()).toBe(3)
	})

	test('does not read a body whose size alone exceeds the remaining budget', () => {
		const store = {
			size: () => 5,
			readWithSize: () => {
				throw new Error('must not read over-budget body')
			},
		}
		const budget = createMaterializationBudget(store, 4)
		expect(budget.read(REF_A)).toBe(BODY_OMITTED_PLACEHOLDER)
	})
})
