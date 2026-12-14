// The task-identity header above the Watch stage. It renders the generated summary when one is ready, the deterministic identity otherwise, and a fallback label while the thread is loading or unreadable so the bar is never blank. The title and machine fields stay text nodes; the task and feedback prose goes through the supplied sanitized Markdown renderer so links and formatting survive.

import type { LooseH, Vnode, VnodeChildInput } from '../../vendor/hyperapp.js'
import { effortDescription, effortLabel, involvementDescription, involvementLabel, isEffort, isInvolvement } from '../run-levels.js'
import type { TaskLineage, TaskThreadResponse } from './wire.js'

type RenderMarkdown = (text: string) => VnodeChildInput

export const TASK_IDENTITY_FALLBACK_TITLE_MAX_CHARS = 160

const FEEDBACK_ENTRY_KINDS: ReadonlySet<string> = new Set(['answer', 'inquiry', 'plan_modification'])

export interface TaskIdentityFallback {
	title: string
	description: string | null
}

export interface TaskIdentityFeedback {
	entryId: string
	text: string
}

export interface TaskIdentityHeaderWarning {
	text: string
	title: string
}

export interface TaskIdentityLevelDisplay {
	label: string
	description: string
}

export interface TaskIdentityHeaderDescriptor {
	title: string
	description: string
	effort: TaskIdentityLevelDisplay | null
	involvement: TaskIdentityLevelDisplay | null
	currentTask: string | null
	currentTaskEntryId: string | null
	originalTask: string | null
	originalTaskEntryId: string | null
	continuationCount: number
	resumeCount: number
	lineageWarning: TaskIdentityHeaderWarning | null
	feedback: TaskIdentityFeedback | null
	summaryPending: boolean
	usingFallback: boolean
}

export interface TaskIdentityHeaderInput {
	thread: TaskThreadResponse | null
	fallback: TaskIdentityFallback
	effort: string | null
	involvement: string | null
	summaryRequestPending: boolean
	summaryRequestFailed: boolean
}

export interface TaskIdentityHeaderProps {
	descriptor: TaskIdentityHeaderDescriptor
	onOpenHistory: unknown
	onOpenEntry?: (entryId: string) => unknown
	renderMarkdown?: RenderMarkdown
	historyEnabled?: boolean
}

function nonBlank(value: string | null | undefined): string | null {
	if (typeof value !== 'string') return null
	const trimmed = value.trim()
	return trimmed === '' ? null : trimmed
}

function taskText(value: string | null | undefined): string | null {
	return nonBlank(value)
}

function clampTitle(title: string): string {
	if (title.length <= TASK_IDENTITY_FALLBACK_TITLE_MAX_CHARS) return title
	return title.slice(0, TASK_IDENTITY_FALLBACK_TITLE_MAX_CHARS - 1) + '\u2026'
}

function pluralCount(count: number, singular: string, plural: string): string {
	return `${count} ${count === 1 ? singular : plural}`
}

function lineageWarning(lineage: TaskLineage): TaskIdentityHeaderWarning | null {
	const reasons: string[] = []
	if (!lineage.complete) reasons.push('the lineage is incomplete')
	if (!lineage.resumeCountComplete) reasons.push('the resume count is incomplete')
	if (lineage.missingParentRunId !== null) reasons.push(`parent run ${lineage.missingParentRunId} is missing`)
	if (lineage.truncatedReason !== null) reasons.push(`the lineage was truncated (${lineage.truncatedReason})`)
	if (reasons.length === 0) return null
	return { text: 'Lineage incomplete', title: reasons.join('; ') }
}

function feedbackFor(thread: TaskThreadResponse, currentTask: string | null): TaskIdentityFeedback | null {
	const latest = thread.identity.latestHumanEvent
	if (latest === null || !FEEDBACK_ENTRY_KINDS.has(latest.kind)) return null
	const text = thread.entries.find((candidate) => candidate.id === latest.entryId)?.text ?? latest.text
	if (text === currentTask) return null
	return { entryId: latest.entryId, text }
}

function taskEntryId(thread: TaskThreadResponse, runId: string): string {
	return thread.entries.find((entry) => entry.kind === 'task' && entry.runId === runId)?.id ?? `task:${runId}`
}

function effortDisplay(value: string | null): TaskIdentityLevelDisplay | null {
	if (!isEffort(value)) return null
	return { label: effortLabel(value), description: effortDescription(value) }
}

function involvementDisplay(value: string | null): TaskIdentityLevelDisplay | null {
	if (!isInvolvement(value)) return null
	return { label: involvementLabel(value), description: involvementDescription(value) }
}

export function deriveTaskIdentityHeader(input: TaskIdentityHeaderInput): TaskIdentityHeaderDescriptor {
	const thread = input.thread
	const effort = effortDisplay(input.effort)
	const involvement = involvementDisplay(input.involvement)
	if (thread === null) {
		const title = clampTitle(nonBlank(input.fallback.title) ?? 'No run selected')
		return {
			title,
			description: nonBlank(input.fallback.description) ?? '',
			effort,
			involvement,
			currentTask: null,
			currentTaskEntryId: null,
			originalTask: null,
			originalTaskEntryId: null,
			continuationCount: 0,
			resumeCount: 0,
			lineageWarning: null,
			feedback: null,
			summaryPending: input.summaryRequestPending && !input.summaryRequestFailed,
			usingFallback: true,
		}
	}
	const identity = thread.identity
	const summary = thread.summaryState === 'ready' ? thread.summary : null
	const title = nonBlank(summary === null ? identity.title : summary.title)
		?? nonBlank(input.fallback.title)
		?? thread.runId
	const description = nonBlank(summary === null ? identity.description : summary.description) ?? nonBlank(input.fallback.description) ?? ''
	const currentTask = taskText(identity.currentTask === null ? null : identity.currentTask.text)
	const originalTaskText = taskText(identity.originalTask === null ? null : identity.originalTask.text)
	const originalTask = originalTaskText !== null && originalTaskText !== currentTask ? originalTaskText : null
	return {
		title,
		description,
		effort,
		involvement,
		currentTask,
		currentTaskEntryId: identity.currentTask === null ? null : taskEntryId(thread, identity.currentTask.runId),
		originalTask,
		originalTaskEntryId: originalTask === null || identity.originalTask === null ? null : taskEntryId(thread, identity.originalTask.runId),
		continuationCount: identity.lineage.continuationCount,
		resumeCount: identity.lineage.resumeCount,
		lineageWarning: lineageWarning(identity.lineage),
		feedback: feedbackFor(thread, currentTask),
		summaryPending: !input.summaryRequestFailed && (input.summaryRequestPending || thread.summaryState === 'pending'),
		usingFallback: false,
	}
}

function TaskLine(h: LooseH, label: string, text: string, entryId: string | null, renderMarkdown: RenderMarkdown, onclick: unknown): Vnode {
	return h('button', { type: 'button', class: 'task-identity-task', title: text, 'data-entry-id': entryId ?? '', onclick }, [
		h('span', { class: 'task-identity-task-label' }, label),
		h('span', { class: 'task-identity-task-text markdown' }, renderMarkdown(text)),
	])
}

export function TaskIdentityHeader(h: LooseH, props: TaskIdentityHeaderProps): Vnode {
	const descriptor = props.descriptor
	const renderMarkdown: RenderMarkdown = props.renderMarkdown ?? ((text) => text)
	const openEntry = (entryId: string | null): unknown => entryId === null ? props.onOpenHistory : props.onOpenEntry === undefined ? props.onOpenHistory : props.onOpenEntry(entryId)
	const children: Vnode[] = []
	const titleBlockChildren: Vnode[] = [
		h('h2', { class: descriptor.usingFallback ? 'task-identity-title task-identity-title--fallback' : 'task-identity-title', title: descriptor.title }, descriptor.title),
	]
	if (descriptor.description !== '') {
		titleBlockChildren.push(h('p', { class: 'task-identity-description' }, descriptor.description))
	}
	const levelChildren: Vnode[] = []
	if (descriptor.effort !== null) levelChildren.push(h('span', { class: 'run-effort-badge', title: descriptor.effort.description }, `effort ${descriptor.effort.label}`))
	if (descriptor.involvement !== null) levelChildren.push(h('span', { class: 'run-involvement-badge', title: descriptor.involvement.description }, `involvement ${descriptor.involvement.label}`))
	if (levelChildren.length > 0) titleBlockChildren.push(h('div', { class: 'task-identity-levels' }, levelChildren))
	const actionChildren: Vnode[] = []
	if (descriptor.summaryPending) {
		actionChildren.push(h('span', { class: 'task-identity-summarizing', role: 'status' }, 'Summarizing\u2026'))
	}
	if (props.historyEnabled !== false) actionChildren.push(h('button', { type: 'button', class: 'task-identity-history-button', onclick: props.onOpenHistory }, 'Tasks history'))
	children.push(h('div', { class: 'task-identity-head' }, [
		h('div', { class: 'task-identity-title-block' }, titleBlockChildren),
		h('div', { class: 'task-identity-actions' }, actionChildren),
	]))
	const taskChildren: Vnode[] = []
	if (descriptor.originalTask !== null) taskChildren.push(TaskLine(h, 'Original task', descriptor.originalTask, descriptor.originalTaskEntryId, renderMarkdown, openEntry(descriptor.originalTaskEntryId)))
	if (descriptor.currentTask !== null) taskChildren.push(TaskLine(h, 'Current task', descriptor.currentTask, descriptor.currentTaskEntryId, renderMarkdown, openEntry(descriptor.currentTaskEntryId)))
	if (descriptor.feedback !== null) taskChildren.push(TaskLine(h, 'Feedback', descriptor.feedback.text, descriptor.feedback.entryId, renderMarkdown, openEntry(descriptor.feedback.entryId)))
	if (taskChildren.length > 0) children.push(h('div', { class: 'task-identity-tasks' }, taskChildren))
	const lineageChildren: Vnode[] = [
		h('span', { class: 'task-identity-chip', title: 'Continuations in this task\u2019s lineage' }, pluralCount(descriptor.continuationCount, 'continuation', 'continuations')),
		h('span', { class: 'task-identity-chip', title: 'Resumes recorded across this lineage' }, pluralCount(descriptor.resumeCount, 'resume', 'resumes')),
	]
	if (descriptor.lineageWarning !== null) {
		lineageChildren.push(h('span', { class: 'task-identity-chip task-identity-chip--warning', role: 'status', title: descriptor.lineageWarning.title }, descriptor.lineageWarning.text))
	}
	children.push(h('div', { class: 'task-identity-lineage' }, lineageChildren))
	return h('header', { class: 'task-identity-header', 'aria-label': 'Task identity' }, children)
}
