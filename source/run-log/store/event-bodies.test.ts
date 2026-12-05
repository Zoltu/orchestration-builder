import { describe, expect, test } from 'bun:test'
import type { LogEvent } from '../../executor/types.js'
import { BODY_EXTERNALIZATION_THRESHOLD, collectBodyRefs, externalizeEvent, materializeEvent } from './event-bodies.js'

function eventWith(payload: unknown, bodyRefs?: Record<string, string>): LogEvent {
	return { timestamp: '2026-01-01T00:00:00.000Z', type: 'llm_call', payload, ...(bodyRefs !== undefined ? { bodyRefs } : {}) }
}

function refFor(property: string): string {
	return `sha256:${property.padEnd(64, '0')}`
}

describe('externalizeEvent', () => {
	test('externalizes a large top-level payload property and keeps small ones inline', () => {
		const large = 'x'.repeat(BODY_EXTERNALIZATION_THRESHOLD)
		const event = eventWith({ role: 'planner', sent: large, usage: { totalTokens: 3 } })
		const putCalls: Array<{ value: unknown; ref: string }> = []
		const result = externalizeEvent(event, (value) => {
			const ref = refFor('sent')
			putCalls.push({ value, ref })
			return ref
		})

		expect(putCalls).toEqual([{ value: large, ref: refFor('sent') }])
		expect(result.bodyRefs).toEqual({ sent: refFor('sent') })
		expect(result.event.payload).toEqual({ role: 'planner', usage: { totalTokens: 3 } })
		expect(result.event.bodyRefs).toEqual({ sent: refFor('sent') })
	})

	test('keeps a value exactly below the threshold inline', () => {
		const small = 'x'.repeat(BODY_EXTERNALIZATION_THRESHOLD - 3)
		const event = eventWith({ role: 'planner', sent: small })
		let called = false
		const result = externalizeEvent(event, () => {
			called = true
			return refFor('sent')
		})

		expect(called).toBe(false)
		expect(result.bodyRefs).toEqual({})
		expect(result.event.payload).toEqual({ role: 'planner', sent: small })
		expect(result.event.bodyRefs).toBeUndefined()
	})

	test('externalizes the top-level property as a whole without descending into nested values', () => {
		const large = 'x'.repeat(BODY_EXTERNALIZATION_THRESHOLD)
		const nested = { body: large }
		const event = eventWith({ role: 'planner', nested })
		const putValues: unknown[] = []
		const result = externalizeEvent(event, (value) => {
			putValues.push(value)
			return refFor('nested')
		})

		expect(putValues).toEqual([nested])
		expect(result.bodyRefs).toEqual({ nested: refFor('nested') })
		expect(result.event.payload).toEqual({ role: 'planner' })
	})

	test('preserves existing body refs for properties already externalized', () => {
		const existing = { sent: refFor('sent') }
		const event = eventWith({ role: 'planner' }, existing)
		const result = externalizeEvent(event, () => refFor('received'))

		expect(result.bodyRefs).toEqual(existing)
		expect(result.event.bodyRefs).toEqual(existing)
		expect(result.event.payload).toEqual({ role: 'planner' })
	})
})

describe('materializeEvent', () => {
	test('merges resolved bodies back into the payload and drops bodyRefs', () => {
		const event = eventWith({ role: 'planner', usage: { totalTokens: 3 } }, { sent: refFor('sent'), received: refFor('received') })
		const materialized = materializeEvent(event, (ref) => ({ ref }))

		expect(materialized).toEqual({
			timestamp: event.timestamp,
			type: event.type,
			payload: { role: 'planner', usage: { totalTokens: 3 }, sent: { ref: refFor('sent') }, received: { ref: refFor('received') } },
		})
		expect(event.payload).toEqual({ role: 'planner', usage: { totalTokens: 3 } })
		expect(event.bodyRefs).toEqual({ sent: refFor('sent'), received: refFor('received') })
	})

	test('returns an event without bodyRefs unchanged', () => {
		const event = eventWith({ role: 'planner' })
		expect(materializeEvent(event, () => null)).toBe(event)
	})
})

describe('collectBodyRefs', () => {
	test('collects each ref once across events', () => {
		const events = [eventWith({}, { sent: refFor('sent') }), eventWith({}, { sent: refFor('sent'), received: refFor('received') })]
		expect(collectBodyRefs(events).sort()).toEqual([refFor('received'), refFor('sent')].sort())
	})
})

describe('unsafe payload property names', () => {
	test('defines own __proto__ and constructor properties without polluting object prototypes', () => {
		const payload: unknown = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"polluted":true},"safe":1}')
		const result = externalizeEvent(eventWith(payload), () => refFor('safe'))
		const probe: Record<string, unknown> = {}
		expect(probe['polluted']).toBeUndefined()
		expect(Object.prototype.hasOwnProperty.call(result.event.payload, '__proto__')).toBe(true)
		expect(Object.prototype.hasOwnProperty.call(result.event.payload, 'constructor')).toBe(true)
	})
})

describe('body cap fallback', () => {
	test('keeps an over-cap value inline when the body writer declines it', () => {
		const large = 'x'.repeat(BODY_EXTERNALIZATION_THRESHOLD)
		const result = externalizeEvent(eventWith({ role: 'planner', sent: large }), () => null)
		expect(result.bodyRefs).toEqual({})
		expect(result.event.bodyRefs).toBeUndefined()
		expect(result.event.payload).toEqual({ role: 'planner', sent: large })
	})
})

describe('budgeted event materialization', () => {
	test('caps refs per event and places bounded placeholders for omitted bodies', async () => {
		const { BODY_OMITTED_PLACEHOLDER, MAX_BODY_REFS_PER_EVENT, materializeEventWithBudget } = await import('./event-bodies.js')
		const bodyRefs: Record<string, string> = {}
		for (let index = 0; index < MAX_BODY_REFS_PER_EVENT + 4; index++) bodyRefs[`field${index}`] = `sha256:${String(index).padStart(64, '0')}`
		const reads: string[] = []
		const event = eventWith({ role: 'planner' }, bodyRefs)
		const materialized = materializeEventWithBudget(event, { read: (ref) => {
			reads.push(ref)
			return ref
		} })
		expect(reads.length).toBe(MAX_BODY_REFS_PER_EVENT)
		expect(materialized.payload).toMatchObject({ role: 'planner' })
		expect(Object.values(materialized.payload as Record<string, unknown>)).toContain(BODY_OMITTED_PLACEHOLDER)
	})
})
