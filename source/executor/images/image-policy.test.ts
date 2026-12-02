import { describe, expect, test } from 'bun:test'

import { MAX_IMAGE_EDGE, MAX_IMAGE_DECODE_PIXELS, MAX_IMAGE_INPUT_BYTES, imageTokenBudget, maxEdgeForTokenBudget } from './image-policy.js'
import { imageTokenBudget as exportedBudget, maxEdgeForTokenBudget as exportedEdge } from './index.js'
import { estimateImageTokens } from './image-estimate.js'
import { MAX_IMAGE_DIMENSION } from './image-reference.js'

describe('imageTokenBudget', () => {
	test('converts the character budget at four characters per token', () => {
		expect(imageTokenBudget(4000)).toBe(1000)
		expect(imageTokenBudget(4001)).toBe(1000)
	})

	test('never falls below one token', () => {
		expect(imageTokenBudget(0)).toBe(1)
		expect(imageTokenBudget(3)).toBe(1)
	})

	test('is exported through the images entrypoint', () => {
		expect(exportedBudget(8000)).toBe(imageTokenBudget(8000))
	})
})

describe('maxEdgeForTokenBudget', () => {
	test('grows the edge with the square root of the token budget in 28-pixel patches', () => {
		expect(maxEdgeForTokenBudget(100)).toBe(280)
		expect(maxEdgeForTokenBudget(10000)).toBe(2800)
	})

	test('never drops below 64 pixels and caps at the numeric 4096 maximum edge', () => {
		expect(MAX_IMAGE_EDGE).toBe(4096)
		expect(MAX_IMAGE_EDGE).toBeLessThanOrEqual(MAX_IMAGE_DIMENSION)
		expect(maxEdgeForTokenBudget(1)).toBe(64)
		expect(maxEdgeForTokenBudget(1_000_000)).toBe(MAX_IMAGE_EDGE)
	})

	test('a realistic output edge stays within the token budget', () => {
		for (const maxToolOutputChars of [4_000, 50_000, 100_000, 1_000_000]) {
			const budget = imageTokenBudget(maxToolOutputChars)
			const edge = maxEdgeForTokenBudget(budget)
			expect(estimateImageTokens(edge, edge)).toBeLessThanOrEqual(budget)
		}
	})

	test('is exported through the images entrypoint', () => {
		expect(exportedEdge(10000)).toBe(maxEdgeForTokenBudget(10000))
	})
})

describe('processor bounds', () => {
	test('pin the input byte and decode pixel limits', () => {
		expect(MAX_IMAGE_INPUT_BYTES).toBe(20 * 1024 * 1024)
		expect(MAX_IMAGE_DECODE_PIXELS).toBe(40_000_000)
	})
})
