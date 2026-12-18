import { describe, expect, test } from 'bun:test'
import { planSameRunView, shouldReengageSettledSelection } from './run-selection.js'

describe('planSameRunView', () => {
	test('reactivates a run whose summary is non-terminal', () => {
		expect(planSameRunView({ summaryStatus: 'running', currentStatus: 'success', heldViewStatus: 'success' })).toBe('reactivate')
		expect(planSameRunView({ summaryStatus: 'unknown', currentStatus: null, heldViewStatus: null })).toBe('reactivate')
	})

	test('shows a held suspended pause and refreshes a stale one instead of reactivating it', () => {
		expect(planSameRunView({ summaryStatus: 'suspended', currentStatus: 'suspended', heldViewStatus: 'suspended' })).toBe('show')
		expect(planSameRunView({ summaryStatus: 'suspended', currentStatus: null, heldViewStatus: null })).toBe('refresh')
		expect(planSameRunView({ summaryStatus: 'suspended', currentStatus: 'running', heldViewStatus: 'running' })).toBe('refresh')
	})

	test('refreshes when the held view status is stale', () => {
		expect(planSameRunView({ summaryStatus: 'success', currentStatus: 'success', heldViewStatus: 'running' })).toBe('refresh')
		expect(planSameRunView({ summaryStatus: 'error', currentStatus: 'error', heldViewStatus: 'success' })).toBe('refresh')
	})

	test('refreshes a terminal summary with no held view', () => {
		expect(planSameRunView({ summaryStatus: 'success', currentStatus: 'success', heldViewStatus: null })).toBe('refresh')
	})

	test('refreshes when the held status has not caught up with the summary', () => {
		expect(planSameRunView({ summaryStatus: 'success', currentStatus: null, heldViewStatus: 'success' })).toBe('refresh')
		expect(planSameRunView({ summaryStatus: 'success', currentStatus: 'running', heldViewStatus: 'running' })).toBe('refresh')
	})

	test('shows the held view when its status matches a terminal summary', () => {
		expect(planSameRunView({ summaryStatus: 'success', currentStatus: 'success', heldViewStatus: 'success' })).toBe('show')
		expect(planSameRunView({ summaryStatus: 'interrupted', currentStatus: 'interrupted', heldViewStatus: 'interrupted' })).toBe('show')
	})
})

describe('shouldReengageSettledSelection', () => {
	test('re-arms a settled selection when the run list reports it live again', () => {
		expect(shouldReengageSettledSelection({ summaryStatus: 'running', currentStatus: 'suspended', heldViewStatus: 'suspended' })).toBe(true)
		expect(shouldReengageSettledSelection({ summaryStatus: 'running', currentStatus: 'success', heldViewStatus: 'success' })).toBe(true)
		expect(shouldReengageSettledSelection({ summaryStatus: 'unknown', currentStatus: 'error', heldViewStatus: 'error' })).toBe(true)
	})

	test('refreshes a settled selection when the run list reports a different settled outcome', () => {
		expect(shouldReengageSettledSelection({ summaryStatus: 'interrupted', currentStatus: 'suspended', heldViewStatus: 'suspended' })).toBe(true)
		expect(shouldReengageSettledSelection({ summaryStatus: 'suspended', currentStatus: 'suspended', heldViewStatus: null })).toBe(true)
	})

	test('leaves an already-matching settled selection alone', () => {
		expect(shouldReengageSettledSelection({ summaryStatus: 'suspended', currentStatus: 'suspended', heldViewStatus: 'suspended' })).toBe(false)
		expect(shouldReengageSettledSelection({ summaryStatus: 'success', currentStatus: 'success', heldViewStatus: 'success' })).toBe(false)
	})

	test('does not act while the selected run is still being polled', () => {
		expect(shouldReengageSettledSelection({ summaryStatus: 'suspended', currentStatus: 'running', heldViewStatus: 'running' })).toBe(false)
		expect(shouldReengageSettledSelection({ summaryStatus: 'running', currentStatus: null, heldViewStatus: null })).toBe(false)
		expect(shouldReengageSettledSelection({ summaryStatus: 'running', currentStatus: 'unknown', heldViewStatus: 'unknown' })).toBe(false)
	})
})
