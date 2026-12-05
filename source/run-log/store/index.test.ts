import { describe, expect, test } from 'bun:test'
import type { LogEvent } from '../../executor/types.js'
import { materializeEventsForFormat } from './index.js'

const REF = `sha256:${'a'.repeat(64)}`

function event(): LogEvent {
	return { timestamp: 't0', type: 'llm_call', payload: { role: 'planner' }, bodyRefs: { sent: REF } }
}

describe('materializeEventsForFormat', () => {
	test('legacy format returns raw events unchanged and reads no bodies', () => {
		const events = [event()]
		let reads = 0
		const result = materializeEventsForFormat(events, 1, () => {
			reads++
			return { sent: 'body' }
		})
		expect(result).toBe(events)
		expect(reads).toBe(0)
		expect(result[0]?.bodyRefs).toEqual({ sent: REF })
	})

	test('v2 materializes refs through the supplied reader', () => {
		const events = [event()]
		let reads = 0
		const result = materializeEventsForFormat(events, 2, (ref) => {
			reads++
			return { ref, text: 'body' }
		})
		expect(reads).toBe(1)
		expect(result[0]?.bodyRefs).toBeUndefined()
		expect(result[0]?.payload).toEqual({ role: 'planner', sent: { ref: REF, text: 'body' } })
	})
})
