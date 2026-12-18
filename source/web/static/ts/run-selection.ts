// Decides what selecting the already-selected run should do: re-arm a resumed run, refresh a stale view, or just show the held view.
// The decision reads only the summary, held status, and held view status, so it stays independent of application state and effects.

import { isSettledForPolling, isSuspendedStatus, isTerminalStatus } from './interaction-model.js'
import type { RunStatus } from './interaction-model.js'

export type SameRunViewPlan = 'reactivate' | 'refresh' | 'show'

export interface SameRunViewInput {
	summaryStatus: RunStatus
	currentStatus: RunStatus | null
	heldViewStatus: RunStatus | null
}

export function planSameRunView(input: SameRunViewInput): SameRunViewPlan {
	// A suspended pause is settled, not a run that resumed: show the held pause (or refresh a stale one) instead of re-arming it as if an answer had just landed.
	if (isSuspendedStatus(input.summaryStatus)) {
		if (input.currentStatus === null || input.currentStatus !== input.summaryStatus) return 'refresh'
		if (input.heldViewStatus === null || input.heldViewStatus !== input.summaryStatus) return 'refresh'
		return 'show'
	}
	if (!isTerminalStatus(input.summaryStatus)) return 'reactivate'
	if (input.currentStatus === null || input.currentStatus !== input.summaryStatus) return 'refresh'
	if (input.heldViewStatus === null || input.heldViewStatus !== input.summaryStatus) return 'refresh'
	return 'show'
}

// Whether a run-list poll should re-arm the selected run's per-run polling. While the held status is settled (terminal or suspended), the per-run poll is off, so a run-list status change — the run auto-resumed, was resumed from another tab, or a suspended run was terminated elsewhere — would otherwise leave the detail view and flow frozen at the stale status. A held status that is not settled is still being polled and reconciles on its own, so it is left alone.
export function shouldReengageSettledSelection(input: SameRunViewInput): boolean {
	if (input.currentStatus === null || !isSettledForPolling(input.currentStatus)) return false
	return planSameRunView(input) !== 'show'
}
