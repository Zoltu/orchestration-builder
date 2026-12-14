import { describe, expect, test } from 'bun:test'
import { deriveTaskIdentityHeader, TASK_IDENTITY_FALLBACK_TITLE_MAX_CHARS, TaskIdentityHeader } from './header.js'
import type { TaskIdentity, TaskThreadEntry, TaskThreadResponse } from './wire.js'

interface Vnode {
	tag: string
	props: Record<string, unknown>
	children: VnodeChild[]
}
type VnodeChild = Vnode | string
type VnodeChildInput = VnodeChild | VnodeChildInput[] | null | undefined | boolean

function fakeH(tag: string, props: Record<string, unknown>, children: VnodeChildInput): Vnode {
	return { tag, props, children: normalizeChildren(children) }
}

function normalizeChildren(children: VnodeChildInput): VnodeChild[] {
	const out: VnodeChild[] = []
	pushChildren(out, children)
	return out
}

function pushChildren(out: VnodeChild[], children: VnodeChildInput): void {
	if (children === null || children === undefined || typeof children === 'boolean') return
	if (Array.isArray(children)) {
		for (const child of children) pushChildren(out, child)
		return
	}
	out.push(children)
}

function isVnode(value: VnodeChild): value is Vnode {
	return typeof value !== 'string'
}

function allByTag(vnode: Vnode, tag: string): Vnode[] {
	const found: Vnode[] = []
	for (const child of vnode.children) {
		if (!isVnode(child)) continue
		if (child.tag === tag) found.push(child)
		for (const descendant of allByTag(child, tag)) found.push(descendant)
	}
	return found
}

function allText(vnode: Vnode): string {
	let text = ''
	for (const child of vnode.children) {
		if (typeof child === 'string') text += child
		else text += allText(child)
	}
	return text
}

function entry(overrides: Partial<TaskThreadEntry> = {}): TaskThreadEntry {
	return {
		id: 'entry-1',
		sequence: 0,
		runId: 'run-1',
		timestamp: '2026-01-01T00:00:00.000Z',
		kind: 'task',
		actor: 'human',
		label: 'Initial task',
		text: 'Fix the parser',
		context: null,
		status: null,
		systemKind: null,
		outcome: null,
		questionId: null,
		relatedEntryId: null,
		queueItemId: null,
		source: 'log',
		textTruncated: false,
		...overrides,
	}
}

function identity(overrides: Partial<TaskIdentity> = {}): TaskIdentity {
	return {
		runId: 'run-1',
		status: 'success',
		title: 'Fix the parser',
		description: 'Fix the parser.',
		currentTask: { runId: 'run-1', text: 'Fix the parser', at: '2026-01-01T00:00:00.000Z', source: 'meta' },
		originalTask: { runId: 'run-1', text: 'Fix the parser', at: '2026-01-01T00:00:00.000Z', source: 'meta' },
		lineage: {
			rootRunId: 'run-1',
			parentRunId: null,
			continuationCount: 0,
			resumeCount: 0,
			resumeCountComplete: true,
			depth: 0,
			complete: true,
			missingParentRunId: null,
			truncatedReason: null,
		},
		latestHumanEvent: null,
		...overrides,
	}
}

function thread(identityOverrides: Partial<TaskIdentity> = {}, overrides: Partial<TaskThreadResponse> = {}): TaskThreadResponse {
	const baseIdentity = identity(identityOverrides)
	return {
		formatVersion: 1,
		runId: 'run-1',
		identity: baseIdentity,
		entries: [entry()],
		pagination: { hasMoreOlder: false, nextCursor: null },
		threadFingerprint: 'fingerprint',
		summary: null,
		summaryState: 'none',
		truncated: { entries: false, text: false, lineage: false },
		...overrides,
	}
}

const fallback = { title: 'Fallback title', description: 'Fallback description' }

interface HeaderInputOverrides {
	thread: TaskThreadResponse | null
	fallback: { title: string; description: string | null }
	summaryRequestPending: boolean
	summaryRequestFailed: boolean
	effort?: string | null
	involvement?: string | null
}

function deriveHeader(overrides: HeaderInputOverrides): ReturnType<typeof deriveTaskIdentityHeader> {
	return deriveTaskIdentityHeader({
		thread: overrides.thread,
		fallback: overrides.fallback,
		effort: overrides.effort ?? null,
		involvement: overrides.involvement ?? null,
		summaryRequestPending: overrides.summaryRequestPending,
		summaryRequestFailed: overrides.summaryRequestFailed,
	})
}

describe('deriveTaskIdentityHeader', () => {
	test('falls back to the selected run label while the thread is absent, never rendering blank', () => {
		const descriptor = deriveHeader({ thread: null, fallback, summaryRequestPending: false, summaryRequestFailed: false })
		expect(descriptor.title).toBe('Fallback title')
		expect(descriptor.description).toBe('Fallback description')
		expect(descriptor.usingFallback).toBe(true)
		expect(deriveHeader({ thread: null, fallback: { title: '', description: null }, summaryRequestPending: false, summaryRequestFailed: false }).title).toBe('No run selected')
	})

	test('uses the generated summary title and description only when ready', () => {
		const summary = { formatVersion: 1 as const, runId: 'run-1', fingerprint: 'fp', title: 'Generated title', description: 'Generated description.', generatedAt: '2026-01-01T00:00:00.000Z' }
		const ready = deriveHeader({ thread: thread({}, { summary, summaryState: 'ready' }), fallback, summaryRequestPending: false, summaryRequestFailed: false })
		expect(ready.title).toBe('Generated title')
		expect(ready.description).toBe('Generated description.')
		const failed = deriveHeader({ thread: thread({}, { summary, summaryState: 'failed' }), fallback, summaryRequestPending: false, summaryRequestFailed: false })
		expect(failed.title).toBe('Fix the parser')
		expect(failed.description).toBe('Fix the parser.')
	})

	test('shows the original task only when it differs from the current task', () => {
		const same = deriveHeader({ thread: thread(), fallback, summaryRequestPending: false, summaryRequestFailed: false })
		expect(same.currentTask).toBe('Fix the parser')
		expect(same.originalTask).toBeNull()
		const different = deriveHeader({
			thread: thread({
				currentTask: { runId: 'run-2', text: 'Now add tests', at: '2026-01-01T00:00:00.000Z', source: 'meta' },
				originalTask: { runId: 'run-1', text: 'Fix the parser', at: '2026-01-01T00:00:00.000Z', source: 'meta' },
			}),
			fallback,
			summaryRequestPending: false, summaryRequestFailed: false,
		})
		expect(different.currentTask).toBe('Now add tests')
		expect(different.originalTask).toBe('Fix the parser')
	})

	test('carries lineage counts and warns when the lineage is incomplete or truncated', () => {
		const descriptor = deriveHeader({
			thread: thread({
				lineage: {
					rootRunId: 'run-root',
					parentRunId: 'run-missing',
					continuationCount: 2,
					resumeCount: 3,
					resumeCountComplete: false,
					depth: 2,
					complete: false,
					missingParentRunId: 'run-missing',
					truncatedReason: 'missing_parent',
				},
			}),
			fallback,
			summaryRequestPending: false, summaryRequestFailed: false,
		})
		expect(descriptor.continuationCount).toBe(2)
		expect(descriptor.resumeCount).toBe(3)
		expect(descriptor.lineageWarning === null ? '' : descriptor.lineageWarning.text).toBe('Lineage incomplete')
		expect(descriptor.lineageWarning === null ? '' : descriptor.lineageWarning.title).toContain('run-missing')
	})

	test('exposes effort and involvement display objects and omits absent or invalid levels', () => {
		const descriptor = deriveHeader({
			thread: thread(),
			fallback,
			effort: 'thorough',
			involvement: 'collaborative',
			summaryRequestPending: false, summaryRequestFailed: false,
		})
		expect(descriptor.effort).toEqual({ label: 'Thorough', description: 'The slowest, most meticulous pass. Best for large or important projects.' })
		expect(descriptor.involvement).toEqual({ label: 'Collaborative', description: 'Checks in with you as it goes.' })
		const absent = deriveHeader({ thread: thread(), fallback, effort: 'not-a-level', involvement: 'not-a-level', summaryRequestPending: false, summaryRequestFailed: false })
		expect(absent.effort).toBeNull()
		expect(absent.involvement).toBeNull()
	})

	test('builds feedback from a human answer but not from the current task', () => {
		const answer = entry({ id: 'answer-1', kind: 'answer', actor: 'human', label: 'Answer', text: 'Use PostgreSQL' })
		const answered = deriveHeader({
			thread: thread({ latestHumanEvent: { entryId: 'answer-1', kind: 'answer', label: 'Answer', text: 'Use PostgreSQL', timestamp: answer.timestamp, runId: 'run-1' } }, { entries: [answer] }),
			fallback,
			summaryRequestPending: false, summaryRequestFailed: false,
		})
		expect(answered.feedback).toEqual({ entryId: 'answer-1', text: 'Use PostgreSQL' })
		const task = entry({ id: 'task:run-1', kind: 'task', actor: 'human', label: 'Follow-up', text: 'Fix the parser' })
		const followUpOnly = deriveHeader({
			thread: thread({ latestHumanEvent: { entryId: task.id, kind: 'task', label: 'Follow-up', text: task.text, timestamp: task.timestamp, runId: 'run-1' } }, { entries: [task] }),
			fallback,
			summaryRequestPending: false, summaryRequestFailed: false,
		})
		expect(followUpOnly.feedback).toBeNull()
	})

	test('marks the summary pending while the trigger or the server reports pending', () => {
		expect(deriveHeader({ thread: thread(), fallback, summaryRequestPending: true, summaryRequestFailed: false }).summaryPending).toBe(true)
		expect(deriveHeader({ thread: thread({}, { summaryState: 'pending' }), fallback, summaryRequestPending: false, summaryRequestFailed: false }).summaryPending).toBe(true)
		expect(deriveHeader({ thread: thread({}, { summaryState: 'pending' }), fallback, summaryRequestPending: false, summaryRequestFailed: true }).summaryPending).toBe(false)
	})
})

describe('TaskIdentityHeader', () => {
	test('renders the title, tasks, lineage chips, feedback, and Tasks history button as text', () => {
		const latestEntry = entry({ id: 'a-entry', kind: 'answer', actor: 'human', label: 'Answer', text: 'Use PostgreSQL' })
		const data = thread({ latestHumanEvent: { entryId: 'a-entry', kind: 'answer', label: 'Answer', text: 'Use PostgreSQL', timestamp: latestEntry.timestamp, runId: 'run-1' } }, { entries: [latestEntry] })
		const descriptor = deriveHeader({ thread: data, fallback, effort: 'thorough', involvement: 'collaborative', summaryRequestPending: false, summaryRequestFailed: false })
		const view = TaskIdentityHeader(fakeH, { descriptor, onOpenHistory: 'history' })
		const text = allText(view)
		expect(text).toContain('Fix the parser')
		expect(text).toContain('Current task')
		expect(text).toContain('Feedback')
		expect(text).toContain('0 continuations')
		expect(text).toContain('0 resumes')
		expect(text).toContain('Use PostgreSQL')
		expect(text).toContain('effort Thorough')
		expect(text).toContain('involvement Collaborative')
		const badges = allByTag(view, 'span').filter((span) => span.props.class === 'run-effort-badge' || span.props.class === 'run-involvement-badge')
		expect(badges.map((badge) => badge.props.title)).toEqual(['The slowest, most meticulous pass. Best for large or important projects.', 'Checks in with you as it goes.'])
		const buttons = allByTag(view, 'button')
		expect(buttons.some((button) => button.props.class === 'task-identity-history-button')).toBe(true)
		const feedback = buttons.find((button) => button.props.class === 'task-identity-task' && button.props['data-entry-id'] === 'a-entry')
		expect(feedback === undefined ? null : feedback.props.onclick).toBe('history')
	})

	test('links each task line to its task entry and renders its prose as Markdown', () => {
		const originalEntry = entry({ id: 'task:run-root', runId: 'run-root', label: 'Initial task', text: '# Original\n\n**first**' })
		const currentEntry = entry({ id: 'task:run-1', runId: 'run-1', label: 'Follow-up', text: '## Current\n\n- item' })
		const latestEntry = entry({ id: 'answer-1', kind: 'answer', actor: 'human', label: 'Answer', text: '**Use** PostgreSQL' })
		const data = thread({
			currentTask: { runId: 'run-1', text: currentEntry.text, at: currentEntry.timestamp, source: 'meta' },
			originalTask: { runId: 'run-root', text: originalEntry.text, at: originalEntry.timestamp, source: 'meta' },
			latestHumanEvent: { entryId: latestEntry.id, kind: 'answer', label: 'Answer', text: 'collapsed', timestamp: latestEntry.timestamp, runId: 'run-1' },
		}, { entries: [originalEntry, currentEntry, latestEntry] })
		const descriptor = deriveHeader({ thread: data, fallback, summaryRequestPending: false, summaryRequestFailed: false })
		expect(descriptor.currentTaskEntryId).toBe('task:run-1')
		expect(descriptor.originalTaskEntryId).toBe('task:run-root')
		expect(descriptor.feedback?.text).toBe('**Use** PostgreSQL')
		const opened: string[] = []
		const view = TaskIdentityHeader(fakeH, {
			descriptor,
			onOpenHistory: 'history',
			onOpenEntry: (entryId) => { opened.push(entryId); return `open:${entryId}` },
			renderMarkdown: (text) => fakeH('markdown', {}, text),
		})
		const buttons = allByTag(view, 'button')
		expect(buttons.find((button) => button.props['data-entry-id'] === 'task:run-1')?.props.onclick).toBe('open:task:run-1')
		expect(buttons.find((button) => button.props['data-entry-id'] === 'task:run-root')?.props.onclick).toBe('open:task:run-root')
		expect(buttons.find((button) => button.props['data-entry-id'] === 'answer-1')?.props.onclick).toBe('open:answer-1')
		expect(opened).toEqual(['task:run-root', 'task:run-1', 'answer-1'])
		expect(allByTag(view, 'markdown').map(allText)).toEqual([originalEntry.text, currentEntry.text, latestEntry.text])
	})

	test('renders the selected run levels while the thread is still loading', () => {
		const descriptor = deriveHeader({ thread: null, fallback, effort: 'quick', involvement: 'autonomous', summaryRequestPending: false, summaryRequestFailed: false })
		const view = TaskIdentityHeader(fakeH, { descriptor, onOpenHistory: 'history' })
		const levels = allByTag(view, 'div').find((node) => node.props.class === 'task-identity-levels')
		expect(levels === undefined ? [] : allByTag(levels, 'span').map((span) => allText(span))).toEqual(['effort Quick', 'involvement Autonomous'])
	})

	test('omits absent levels without an empty levels row', () => {
		const descriptor = deriveHeader({ thread: thread(), fallback, effort: null, involvement: null, summaryRequestPending: false, summaryRequestFailed: false })
		const view = TaskIdentityHeader(fakeH, { descriptor, onOpenHistory: 'history' })
		expect(allByTag(view, 'div').some((node) => node.props.class === 'task-identity-levels')).toBe(false)
	})

	test('hides the Tasks history button when no run is selected', () => {
		const descriptor = deriveHeader({ thread: null, fallback: { title: 'No run selected', description: null }, summaryRequestPending: false, summaryRequestFailed: false })
		const view = TaskIdentityHeader(fakeH, { descriptor, onOpenHistory: 'history', historyEnabled: false })
		expect(allByTag(view, 'button').some((button) => button.props.class === 'task-identity-history-button')).toBe(false)
	})
})

describe('fallback title clamping', () => {
	test('clamps a long loading/error fallback title like the deterministic title', () => {
		const longTask = 'x'.repeat(TASK_IDENTITY_FALLBACK_TITLE_MAX_CHARS + 80)
		const descriptor = deriveHeader({ thread: null, fallback: { title: longTask, description: null }, summaryRequestPending: false, summaryRequestFailed: false })
		expect(descriptor.title.length).toBe(TASK_IDENTITY_FALLBACK_TITLE_MAX_CHARS)
		expect(descriptor.title.endsWith('\u2026')).toBe(true)
	})
})
