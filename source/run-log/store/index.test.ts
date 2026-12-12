import { describe, expect, test } from 'bun:test'
import type { LogEvent } from '../../executor/types.js'
import { AGENT_FILE_MAX_BYTES } from './agents.js'
import { BODY_MAX_BYTES } from './body-store.js'
import { LEGACY_RUN_LOG_READ_MAX_BYTES, RUN_LOG_READ_MAX_BYTES, materializeEventsForFormat, runLogReadMaxBytes } from './index.js'

const REF = `sha256:${'a'.repeat(64)}`

function event(): LogEvent {
	return { timestamp: 't0', type: 'llm_call', payload: { role: 'planner' }, bodyRefs: { sent: REF } }
}

describe('run-log read cap', () => {
	test('stays above the body and agent caps so an over-cap inline body cannot make the log unreadable', () => {
		expect(RUN_LOG_READ_MAX_BYTES).toBe(512 * 1024 * 1024)
		expect(RUN_LOG_READ_MAX_BYTES).toBeGreaterThan(BODY_MAX_BYTES)
		expect(RUN_LOG_READ_MAX_BYTES).toBeGreaterThan(AGENT_FILE_MAX_BYTES)
	})

	test('leaves legacy v1 logs uncapped so pre-v2 runs stay resumable', () => {
		expect(runLogReadMaxBytes(1)).toBe(LEGACY_RUN_LOG_READ_MAX_BYTES)
		expect(runLogReadMaxBytes(2)).toBe(RUN_LOG_READ_MAX_BYTES)
	})
})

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
