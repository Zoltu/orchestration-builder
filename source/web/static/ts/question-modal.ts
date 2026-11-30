// Modal for a pending live or parked `ask_human` question.
//
// The overlay is either scoped to the run view (absolute inset 0 within `.pb-flow`) or viewport-wide through `fixed`; the app-shell prompt controller uses the fixed variant so live and parked prompts render on every screen and before WatchScreen's placeholder/terminal early returns. It renders the optional context (or the assistant fallback) and then the question text as sanitized Markdown (via the `renderMarkdown` closure passed in, the same pipeline the product client uses) and the answer input is trusted operator input sent verbatim — never rendered back as Markdown from an untrusted source. When no explicit context was supplied, it renders the same turn's visible assistant text under a fixed label instead, again through the sanitized pipeline. See docs/security.md "Web client rendering pipeline".
//
// `h` and `renderMarkdown` are passed in rather than imported so the component stays free of hyperapp and showdown coupling and is exercisable in tests with fakes (mirroring the run-stage views and markdown.js). The submit handler is supplied by the caller: in the demo harness it advances the frame (the scenario's next frame models the answered state); in the product client it will POST to `/api/answer`.

import type { LooseH, Vnode, VnodeChildInput } from '../vendor/hyperapp.js'

// The sanitized-Markdown renderer the component receives: the createMarkdownRenderer product in the hosts — generic over the host's vnode product, an array of host vnodes and strings, which is children input exactly as `LooseH` accepts it wherever the host's `h` builds the exchange shape — or a single-vnode fake in the tests.
type RenderMarkdown = (text: string) => VnodeChildInput

const QUESTION_MODAL_HEADING_ID = 'question-modal-heading'

const ASSISTANT_FALLBACK_LABEL = 'Previous assistant message (no context was provided)'

// The pending question the modal renders: the ask_human call's question text plus its optional context or assistant fallback. The model's other fields (id, askedAt) are the producer's bookkeeping and are not read here.
export interface PendingQuestion {
	question: string
	context?: unknown
	assistantFallback?: unknown
}

function nonBlankString(value: unknown): string | null {
	return typeof value === 'string' && value.trim() !== '' ? value : null
}

export interface QuestionModalProps {
	question: PendingQuestion
	runLabel?: string | null
	renderMarkdown: RenderMarkdown
	onSubmit: unknown
	onClose?: unknown
	// The parked-question instance may offer termination beside Answer; a post-write blocking question cannot be terminated this way, so that instance omits it.
	onTerminate?: unknown
	answerPending?: boolean
	// A termination request for this same item is in flight: disable the terminate control so it cannot fire twice while the queue reconciles.
	terminatePending?: boolean
	// When true the overlay covers the whole viewport (`position: fixed`) instead of being scoped to the run view's `.pb-flow` containing block. The app-shell prompt controller mounts the modal outside that container on every screen, so it uses the viewport-wide variant for both live and parked prompts.
	fixed?: boolean
	// The app controls the answer textarea only when it supplies both props, so a draft can survive close and reopen; the demo harness and its tests omit both and keep the textarea uncontrolled.
	answerValue?: string
	onAnswerInput?: unknown
}

// The modal overlay: a backdrop over the run view plus a centered card carrying its context (or assistant fallback), the question, and the answer form. The card names which run is asking (`runLabel`). The answer textarea carries `autofocus` so the operator can type immediately without hunting for focus; `answerPending` disables the form while a submit is in flight (the product client's POST path; the harness answers instantly). `onClose` is wired to the backdrop click, an explicit Close button, and Escape on the dialog so the operator can dismiss a pending question without answering it — the Question affordance stays on the answerer node so the modal is re-openable, mirroring the result modal's dismiss path.
export function QuestionModal(h: LooseH, props: QuestionModalProps): Vnode {
	const question = props.question
	const runLabel = props.runLabel
	const renderMarkdown = props.renderMarkdown
	const onSubmit = props.onSubmit
	const onClose = props.onClose
	const onTerminate = props.onTerminate
	const answerPending = props.answerPending === true
	const terminatePending = props.terminatePending === true
	const overlayClass = props.fixed === true ? 'question-modal-overlay question-modal-overlay--fixed' : 'question-modal-overlay'
	const controlledAnswer = props.answerValue !== undefined && props.onAnswerInput !== undefined ? { value: props.answerValue, oninput: props.onAnswerInput } : {}

	const context = nonBlankString(question.context)
	const assistantFallback = context === null ? nonBlankString(question.assistantFallback) : null

	const onKeydown = (state: unknown, event: Event): unknown => {
		if (!('key' in event) || event['key'] !== 'Escape') return state
		event.preventDefault()
		event.stopPropagation()
		return onClose
	}

	return h('div', { class: overlayClass }, [
		h('div', { class: 'question-modal-backdrop', onclick: onClose }),
		h('div', {
			class: 'question-modal-card',
			id: 'question-modal-card',
			role: 'dialog',
			'aria-modal': 'true',
			'aria-labelledby': QUESTION_MODAL_HEADING_ID,
			onkeydown: onKeydown,
		}, [
			h('p', { class: 'question-modal-heading', id: QUESTION_MODAL_HEADING_ID }, runLabel !== null && runLabel !== undefined && runLabel !== ''
				? `Question from ${runLabel}`
				: 'Question'),
			context !== null
				? h('div', { class: 'question-modal-context question-context markdown' }, renderMarkdown(context))
				: null,
			assistantFallback !== null
				? h('div', { class: 'question-modal-fallback' }, [
					h('p', { class: 'question-modal-fallback-label' }, ASSISTANT_FALLBACK_LABEL),
					h('div', { class: 'question-modal-fallback-content question-context markdown' }, renderMarkdown(assistantFallback)),
				])
				: null,
			h('div', { class: 'question-modal-question markdown' }, renderMarkdown(question.question)),
			h('form', { class: 'question-modal-form', onsubmit: onSubmit }, [
				h('textarea', { rows: '4', placeholder: 'your answer', autofocus: true, disabled: answerPending, ...controlledAnswer }),
				h('div', { class: 'question-modal-actions' }, [
					h('button', { type: 'submit', disabled: answerPending }, 'Answer'),
					onTerminate !== undefined
						? h('button', { type: 'button', class: 'question-modal-terminate', disabled: answerPending || terminatePending, onclick: onTerminate }, 'Terminate task')
						: null,
					h('button', { type: 'button', class: 'question-modal-close', onclick: onClose }, 'Close'),
				]),
			]),
		]),
	])
}
