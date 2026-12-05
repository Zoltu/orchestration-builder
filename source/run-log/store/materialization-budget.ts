import { BODY_OMITTED_PLACEHOLDER, type BodyReadBudget } from './event-bodies.js'

export const MATERIALIZATION_MAX_BYTES = 4 * 1024 * 1024

export interface BodySizeReader {
	size: (ref: string) => number | null
	readWithSize: (ref: string) => { value: unknown; bytes: number }
}

export interface MaterializationBudget extends BodyReadBudget {
	usedBytes: () => number
}

export function createMaterializationBudget(store: BodySizeReader, maxBytes: number = MATERIALIZATION_MAX_BYTES): MaterializationBudget {
	const cache = new Map<string, unknown>()
	let usedBytes = 0
	return {
		read(ref) {
			if (cache.has(ref)) return cache.get(ref)
			const size = store.size(ref)
			if (size === null || usedBytes + size > maxBytes) return BODY_OMITTED_PLACEHOLDER
			const result = store.readWithSize(ref)
			if (usedBytes + result.bytes > maxBytes) return BODY_OMITTED_PLACEHOLDER
			cache.set(ref, result.value)
			usedBytes += result.bytes
			return result.value
		},
		usedBytes: () => usedBytes,
	}
}
