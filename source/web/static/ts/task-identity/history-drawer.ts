// The task-history drawer: the app-shell modal that shows the human↔orchestrator thread grouped by run from root to current. Human and orchestrator turns render their prose through the caller's sanitized Markdown renderer; system markers and every machine field (labels, timestamps, run ids, statuses) stay plain text. Only task-thread entries are rendered, so reasoning, tool, and subagent traffic cannot leak in through this surface.

import type { LooseH, Vnode, VnodeChildInput } from '../../vendor/hyperapp.js'
import { effortDescription, effortLabel, involvementDescription, involvementLabel } from '../run-levels.js'
import type { EffortLevel, InvolvementLevel } from '../run-levels.js'
import type { TaskThreadEntry, TaskThreadResponse, TaskThreadRunInfo } from './wire.js'
import type { TaskThreadLoadState, TaskThreadOlderLoadState } from './state.js'

type RenderMarkdown = (text: string) => VnodeChildInput

const TASK_HISTORY_HEADING_ID = 'task-history-heading'

interface CollapsedResumeSummary {
	collapsedResumes: true
	id: string
	text: string
}

type TaskHistoryEntryView = TaskThreadEntry | CollapsedResumeSummary

export interface TaskHistoryRunGroup {
	runId: string
	entries: TaskHistoryEntryView[]
	effort: EffortLevel | null
	involvement: InvolvementLevel | null
	isRoot: boolean
	isCurrent: boolean
}

function isCollapsedResumeSummary(entry: TaskHistoryEntryView): entry is CollapsedResumeSummary {
	return 'collapsedResumes' in entry
}

export interface TaskHistoryDrawerProps {
	thread: TaskThreadResponse | null
	loadState: TaskThreadLoadState
	olderLoadState?: TaskThreadOlderLoadState
	renderMarkdown: RenderMarkdown
	onClose: unknown
	onRetryLoad?: unknown
	onRetrySummary?: unknown
	onLoadOlder?: unknown
	summaryRequestPending?: boolean
	summaryRequestFailed?: boolean
	width?: number | null
	onResizeStart?: unknown
}

function findGroupIndex(groups: readonly TaskHistoryRunGroup[], runId: string): number {
	return groups.findIndex((group) => group.runId === runId)
}

function moveGroup(groups: TaskHistoryRunGroup[], runId: string, position: 'first' | 'last'): void {
	const index = findGroupIndex(groups, runId)
	if (index < 0) return
	const [group] = groups.splice(index, 1)
	if (group === undefined) return
	if (position === 'first') groups.unshift(group)
	else groups.push(group)
}

function groupTaskThreadEntries(thread: TaskThreadResponse): TaskHistoryRunGroup[] {
	if (thread.entries.length === 0) return []
	const groups: TaskHistoryRunGroup[] = []
	const indexByRun = new Map<string, number>()
	const runInfoByRun = new Map<string, TaskThreadRunInfo>()
	for (const run of thread.runs ?? []) runInfoByRun.set(run.runId, run)
	for (const entry of thread.entries) {
		const existingIndex = indexByRun.get(entry.runId)
		if (existingIndex !== undefined) {
			const existing = groups[existingIndex]
			if (existing !== undefined) existing.entries.push(entry)
			continue
		}
		indexByRun.set(entry.runId, groups.length)
		const runInfo = runInfoByRun.get(entry.runId)
		groups.push({ runId: entry.runId, entries: [entry], effort: runInfo?.effort ?? null, involvement: runInfo?.involvement ?? null, isRoot: false, isCurrent: false })
	}
	moveGroup(groups, thread.identity.lineage.rootRunId, 'first')
	moveGroup(groups, thread.runId, 'last')
	for (const group of groups) {
		group.isRoot = group.runId === thread.identity.lineage.rootRunId
		group.isCurrent = group.runId === thread.runId
		group.entries = collapseConsecutiveResumes(group.entries)
	}
	return groups
}

function isResumeEntry(entry: TaskHistoryEntryView): entry is TaskThreadEntry {
	return !isCollapsedResumeSummary(entry) && entry.kind === 'system' && entry.systemKind === 'resume'
}

function pluralUnit(value: number, unit: string): string {
	return `${value} ${unit}${value === 1 ? '' : 's'}`
}

function resumeSpan(start: string, end: string): string {
	const startMs = Date.parse(start)
	const endMs = Date.parse(end)
	const elapsedMs = Number.isNaN(startMs) || Number.isNaN(endMs) ? 0 : Math.max(0, endMs - startMs)
	const seconds = Math.round(elapsedMs / 1000)
	if (seconds < 60) return pluralUnit(seconds, 'second')
	const minutes = Math.round(seconds / 60)
	if (minutes < 60) return pluralUnit(minutes, 'minute')
	const hours = Math.round(minutes / 60)
	if (hours < 24) return pluralUnit(hours, 'hour')
	return pluralUnit(Math.round(hours / 24), 'day')
}

function collapseConsecutiveResumes(entries: TaskHistoryEntryView[]): TaskHistoryEntryView[] {
	const collapsed: TaskHistoryEntryView[] = []
	let index = 0
	while (index < entries.length) {
		const first = entries[index]
		if (first === undefined || !isResumeEntry(first)) {
			if (first !== undefined) collapsed.push(first)
			index++
			continue
		}
		let lastIndex = index
		while (lastIndex + 1 < entries.length) {
			const next = entries[lastIndex + 1]
			if (next === undefined || !isResumeEntry(next)) break
			lastIndex++
		}
		const count = lastIndex - index + 1
		if (count === 1) {
			collapsed.push(first)
		} else {
			const last = entries[lastIndex]
			if (last === undefined || !isResumeEntry(last)) throw new Error('resume collapse lost its last entry')
			collapsed.push({
				collapsedResumes: true,
				id: `resume-summary:${first.id}`,
				text: `Resumed ${count} times over ${resumeSpan(first.timestamp, last.timestamp)}`,
			})
		}
		index = lastIndex + 1
	}
	return collapsed
}

function actorLabel(entry: TaskThreadEntry): string {
	if (entry.actor === 'human') return 'You'
	if (entry.actor === 'orchestrator') return 'Orchestrator'
	return 'System'
}

function entryClassName(entry: TaskThreadEntry): string {
	const classes = ['task-history-entry', `task-history-entry--${entry.actor}`]
	if (entry.systemKind !== null) classes.push(`task-history-entry--system-${entry.systemKind}`)
	return classes.join(' ')
}

function entryMeta(h: LooseH, entry: TaskThreadEntry): Vnode {
	const chips: Vnode[] = [h('span', { class: 'task-history-entry-actor' }, actorLabel(entry))]
	if (entry.status !== null) chips.push(h('span', { class: 'task-history-entry-status' }, entry.status))
	if (entry.outcome !== null) chips.push(h('span', { class: 'task-history-entry-outcome' }, entry.outcome))
	return h('div', { class: 'task-history-entry-meta' }, [
		h('span', { class: 'task-history-entry-label' }, entry.label),
		...chips,
		h('time', { class: 'task-history-entry-time', datetime: entry.timestamp }, entry.timestamp),
	])
}

function entryBody(h: LooseH, entry: TaskThreadEntry, renderMarkdown: RenderMarkdown): Vnode[] {
	const children: Vnode[] = []
	if (entry.actor === 'system') children.push(h('p', { class: 'task-history-entry-text task-history-entry-text--system' }, entry.text))
	else children.push(h('div', { class: 'task-history-entry-text markdown' }, renderMarkdown(entry.text)))
	if (entry.context !== null && entry.context !== '') {
		if (entry.actor === 'system') children.push(h('p', { class: 'task-history-entry-context task-history-entry-context--system' }, entry.context))
		else children.push(h('div', { class: 'task-history-entry-context markdown' }, renderMarkdown(entry.context)))
	}
	if (entry.textTruncated) children.push(h('p', { class: 'task-history-entry-truncated' }, 'This turn was truncated.'))
	return children
}

function RunGroup(h: LooseH, group: TaskHistoryRunGroup, index: number, total: number, renderMarkdown: RenderMarkdown): Vnode {
	const tags: Vnode[] = []
	if (group.isRoot) tags.push(h('span', { class: 'task-history-run-tag' }, 'root'))
	if (group.isCurrent) tags.push(h('span', { class: 'task-history-run-tag task-history-run-tag--current' }, 'current'))
	const levels: Vnode[] = []
	if (group.effort !== null) levels.push(h('span', { class: 'run-effort-badge', title: effortDescription(group.effort) }, `effort ${effortLabel(group.effort)}`))
	if (group.involvement !== null) levels.push(h('span', { class: 'run-involvement-badge', title: involvementDescription(group.involvement) }, `involvement ${involvementLabel(group.involvement)}`))
	const entries: Vnode[] = group.entries.map((entry) => {
		if (isCollapsedResumeSummary(entry)) {
			return h('li', { class: 'task-history-entry task-history-entry--system task-history-entry--system-resume task-history-entry--resume-summary', id: `task-history-entry-${entry.id}` }, [
				h('p', { class: 'task-history-resume-summary' }, entry.text),
			])
		}
		return h('li', { class: entryClassName(entry), id: `task-history-entry-${entry.id}`, 'data-entry-id': entry.id, 'data-system-kind': entry.systemKind ?? '' }, [
			entryMeta(h, entry),
			...entryBody(h, entry, renderMarkdown),
		])
	})
	return h('section', { class: 'task-history-run' }, [
		h('header', { class: 'task-history-run-heading' }, [
			h('span', { class: 'task-history-run-index' }, `Run ${index + 1} of ${total}`),
			h('span', { class: 'task-history-run-id' }, group.runId),
			...tags,
			...levels,
		]),
		h('ol', { class: 'task-history-entries' }, entries),
	])
}

function drawerStatus(h: LooseH, props: TaskHistoryDrawerProps): Vnode | null {
	const thread = props.thread
	if (thread === null) return null
	if (props.summaryRequestFailed === true || thread.summaryState === 'failed') {
		const retry = props.onRetrySummary === undefined
			? null
			: h('button', { type: 'button', class: 'task-history-summary-retry', onclick: props.onRetrySummary }, 'Retry summary')
		return h('div', { class: 'task-history-summary-status task-history-summary-status--failed', role: 'alert' }, [
			h('span', {}, 'Summary unavailable.'),
			retry,
		])
	}
	if (props.summaryRequestPending === true || thread.summaryState === 'pending') {
		return h('p', { class: 'task-history-summary-status', role: 'status' }, 'Summarizing\u2026')
	}
	return null
}

function loadOlderControl(h: LooseH, props: TaskHistoryDrawerProps): Vnode | null {
	const thread = props.thread
	if (thread === null || !thread.pagination.hasMoreOlder) return null
	const loading = props.olderLoadState === 'loading'
	const failed = props.olderLoadState === 'error'
	const label = loading ? 'Loading older turns\u2026' : failed ? 'Retry loading older turns' : 'Load older turns'
	const children: Vnode[] = [
		h('button', { type: 'button', class: `task-history-load-older${failed ? ' task-history-load-older--error' : ''}`, disabled: loading, 'aria-busy': loading ? 'true' : 'false', onclick: props.onLoadOlder }, label),
	]
	if (failed) children.push(h('span', { class: 'task-history-load-older-error', role: 'alert' }, 'Older turns could not be loaded.'))
	return h('div', { class: 'task-history-older-control' }, children)
}

function drawerBody(h: LooseH, props: TaskHistoryDrawerProps): Vnode[] {
	const thread = props.thread
	if (thread === null) {
		if (props.loadState === 'idle') return [h('p', { class: 'task-history-state' }, 'Select a run to see its tasks.')]
		if (props.loadState === 'error') {
			const retry = props.onRetryLoad === undefined
				? null
				: h('button', { type: 'button', class: 'task-history-retry', onclick: props.onRetryLoad }, 'Retry')
			return [h('div', { class: 'task-history-state task-history-state--error', role: 'alert' }, [
				h('p', {}, 'Task history could not be loaded.'),
				retry,
			])]
		}
		return [h('p', { class: 'task-history-state', role: 'status' }, 'Loading task history\u2026')]
	}
	const children: Vnode[] = []
	const status = drawerStatus(h, props)
	if (status !== null) children.push(status)
	if (thread.truncated.entries) children.push(h('p', { class: 'task-history-notice' }, 'Older turns were omitted from this history.'))
	if (thread.truncated.text) children.push(h('p', { class: 'task-history-notice' }, 'Some turn text was shortened.'))
	if (thread.truncated.lineage) children.push(h('p', { class: 'task-history-notice task-history-notice--warning' }, 'The lineage is incomplete; some earlier runs may be missing.'))
	const olderControl = loadOlderControl(h, props)
	if (olderControl !== null) children.push(olderControl)
	if (thread.entries.length === 0) {
		children.push(h('p', { class: 'task-history-state' }, 'No task turns recorded yet.'))
		return children
	}
	const groups = groupTaskThreadEntries(thread)
	for (let index = 0; index < groups.length; index++) {
		const group = groups[index]
		if (group === undefined) continue
		children.push(RunGroup(h, group, index, groups.length, props.renderMarkdown))
	}
	return children
}

// The Close button takes focus on mount; a full focus trap and shell inerting are deferred, so the drawer remains a keyboard-dismissable dialog without claiming to isolate background focus.
function TaskHistoryDrawer(h: LooseH, props: TaskHistoryDrawerProps): Vnode {
	const style = props.width === undefined || props.width === null ? undefined : { width: `${props.width}px` }
	return h('div', { class: 'task-history-overlay' }, [
		h('div', { class: 'task-history-backdrop', onclick: props.onClose }),
		h('section', { class: 'task-history-drawer', style, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': TASK_HISTORY_HEADING_ID }, [
			h('div', { class: 'task-history-resize-handle', role: 'separator', 'aria-orientation': 'vertical', title: 'Drag to resize', onpointerdown: props.onResizeStart }),
			h('header', { class: 'task-history-head' }, [
				h('div', { class: 'task-history-heading-block' }, [
					h('h2', { class: 'task-history-heading', id: TASK_HISTORY_HEADING_ID }, 'Tasks history'),
					props.thread === null ? null : h('p', { class: 'task-history-run-id' }, props.thread.runId),
				]),
				h('button', { type: 'button', class: 'task-history-close', autofocus: true, onclick: props.onClose }, 'Close'),
			]),
			h('div', { class: 'task-history-body' }, drawerBody(h, props)),
		]),
	])
}

export interface TaskHistoryDrawerRenderer {
	render(h: LooseH, props: TaskHistoryDrawerProps): Vnode
	clear(): void
}

interface TaskHistoryDrawerCache {
	h: LooseH
	thread: TaskThreadResponse | null
	loadState: TaskThreadLoadState
	olderLoadState: TaskThreadOlderLoadState
	renderMarkdown: RenderMarkdown
	onClose: unknown
	onRetryLoad: unknown
	onRetrySummary: unknown
	onLoadOlder: unknown
	summaryRequestPending: boolean
	summaryRequestFailed: boolean
	width: number | null
	onResizeStart: unknown
	vnode: Vnode
}

export function createTaskHistoryDrawerRenderer(): TaskHistoryDrawerRenderer {
	let cached: TaskHistoryDrawerCache | null = null
	return {
		clear(): void {
			cached = null
		},
		render(h: LooseH, props: TaskHistoryDrawerProps): Vnode {
			if (cached !== null
				&& cached.h === h
				&& cached.thread === props.thread
				&& cached.loadState === props.loadState
				&& cached.olderLoadState === (props.olderLoadState === undefined ? 'idle' : props.olderLoadState)
				&& cached.renderMarkdown === props.renderMarkdown
				&& cached.onClose === props.onClose
				&& cached.onRetryLoad === props.onRetryLoad
				&& cached.onRetrySummary === props.onRetrySummary
				&& cached.onLoadOlder === props.onLoadOlder
				&& cached.summaryRequestPending === (props.summaryRequestPending === true)
				&& cached.summaryRequestFailed === (props.summaryRequestFailed === true)
				&& cached.width === (props.width === undefined ? null : props.width)
				&& cached.onResizeStart === props.onResizeStart) {
				return cached.vnode
			}
			const vnode = TaskHistoryDrawer(h, props)
			cached = {
				h,
				thread: props.thread,
				loadState: props.loadState,
				olderLoadState: props.olderLoadState === undefined ? 'idle' : props.olderLoadState,
				renderMarkdown: props.renderMarkdown,
				onClose: props.onClose,
				onRetryLoad: props.onRetryLoad,
				onRetrySummary: props.onRetrySummary,
				onLoadOlder: props.onLoadOlder,
				summaryRequestPending: props.summaryRequestPending === true,
				summaryRequestFailed: props.summaryRequestFailed === true,
				width: props.width === undefined ? null : props.width,
				onResizeStart: props.onResizeStart,
				vnode,
			}
			return vnode
		},
	}
}
