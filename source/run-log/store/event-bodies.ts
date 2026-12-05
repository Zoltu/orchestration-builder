import type { LogEvent } from '../../executor/types.js'
import { isObject } from '../../executor/validation.js'

export const BODY_EXTERNALIZATION_THRESHOLD = 4096
export const DISPLAY_SKIPPED_BODY_PROPERTIES: ReadonlySet<string> = new Set(['wireSent'])
export const MAX_BODY_REFS_PER_EVENT = 16
export const BODY_OMITTED_PLACEHOLDER = '[body omitted]'

export type PutBody = (value: unknown) => string | null
export type ReadBody = (ref: string) => unknown

export interface BodyReadBudget {
	read: (ref: string) => unknown
}

export interface ExternalizedEvent {
	event: LogEvent
	bodyRefs: Record<string, string>
}

const UNSAFE_PAYLOAD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function hasKeys(value: Record<string, unknown>): boolean {
	return Object.keys(value).length > 0
}

function defineOwn(target: Record<string, unknown>, property: string, value: unknown): void {
	Object.defineProperty(target, property, { value, enumerable: true, configurable: true, writable: true })
}

function setPayloadProperty(payload: Record<string, unknown>, property: string, value: unknown): void {
	if (UNSAFE_PAYLOAD_KEYS.has(property)) {
		defineOwn(payload, property, value)
		return
	}
	payload[property] = value
}

export function externalizeEvent(event: LogEvent, putBody: PutBody): ExternalizedEvent {
	const bodyRefs: Record<string, string> = { ...(event.bodyRefs ?? {}) }
	if (!isObject(event.payload)) {
		const externalized: LogEvent = { timestamp: event.timestamp, type: event.type, ...(event.seq !== undefined ? { seq: event.seq } : {}), payload: event.payload }
		if (hasKeys(bodyRefs)) externalized.bodyRefs = bodyRefs
		return { event: externalized, bodyRefs }
	}
	const payload: Record<string, unknown> = {}
	for (const [property, value] of Object.entries(event.payload)) {
		const serialized = JSON.stringify(value)
		if (serialized === undefined || serialized.length < BODY_EXTERNALIZATION_THRESHOLD) {
			setPayloadProperty(payload, property, value)
			continue
		}
		const ref = putBody(value)
		if (ref === null) {
			setPayloadProperty(payload, property, value)
			continue
		}
		setPayloadProperty(bodyRefs, property, ref)
	}
	const externalized: LogEvent = { timestamp: event.timestamp, type: event.type, ...(event.seq !== undefined ? { seq: event.seq } : {}), payload }
	if (hasKeys(bodyRefs)) externalized.bodyRefs = bodyRefs
	return { event: externalized, bodyRefs }
}

export function materializeEvent(event: LogEvent, readBody: ReadBody, skipProperties?: ReadonlySet<string>): LogEvent {
	if (event.bodyRefs === undefined) return event
	const payload: Record<string, unknown> = isObject(event.payload) ? { ...event.payload } : {}
	for (const [property, ref] of Object.entries(event.bodyRefs)) {
		if (skipProperties?.has(property) === true) continue
		setPayloadProperty(payload, property, readBody(ref))
	}
	return { timestamp: event.timestamp, type: event.type, ...(event.seq !== undefined ? { seq: event.seq } : {}), payload }
}

export function materializeEventForDisplay(event: LogEvent, readBody: ReadBody): LogEvent {
	return materializeEvent(event, readBody, DISPLAY_SKIPPED_BODY_PROPERTIES)
}

export function collectBodyRefs(events: LogEvent[]): string[] {
	const refs = new Set<string>()
	for (const event of events) {
		if (event.bodyRefs === undefined) continue
		for (const ref of Object.values(event.bodyRefs)) refs.add(ref)
	}
	return [...refs]
}

export function materializeEventWithBudget(event: LogEvent, budget: BodyReadBudget, skipProperties?: ReadonlySet<string>): LogEvent {
	if (event.bodyRefs === undefined) return event
	const payload: Record<string, unknown> = isObject(event.payload) ? { ...event.payload } : {}
	let refCount = 0
	for (const [property, ref] of Object.entries(event.bodyRefs)) {
		if (skipProperties?.has(property) === true) continue
		if (refCount >= MAX_BODY_REFS_PER_EVENT) {
			setPayloadProperty(payload, property, BODY_OMITTED_PLACEHOLDER)
			continue
		}
		refCount++
		setPayloadProperty(payload, property, budget.read(ref))
	}
	return { timestamp: event.timestamp, type: event.type, ...(event.seq !== undefined ? { seq: event.seq } : {}), payload }
}
