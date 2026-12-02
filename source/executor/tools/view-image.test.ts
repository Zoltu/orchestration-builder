import { describe, expect, test } from 'bun:test'

import { createToolError } from '../errors.js'
import { MAX_IMAGE_DECODE_PIXELS, MAX_IMAGE_INPUT_BYTES, imageTokenBudget, maxEdgeForTokenBudget } from '../images/image-policy.js'
import type { ImageProcessPolicy, ImageProcessor, ProcessedImageFailure, ProcessedImageResult } from '../images/image-processor.js'
import type { ImageStore } from '../images/image-store.js'
import type { ImageReference, ToolResult } from '../types.js'
import type { PathResolution } from '../workspace-path.js'
import { createViewImageHandler, type ReadImageFileResult } from './view-image.js'

const REFERENCE: ImageReference = { sha256: 'a'.repeat(64), mimeType: 'image/png', width: 10, height: 20 }

interface RecordingStore extends ImageStore {
	readonly puts: Array<{ dataUrl: string; mimeType: string }>
	readonly verified: ImageReference[]
}

function createRecordingStore(): RecordingStore {
	const puts: Array<{ dataUrl: string; mimeType: string }> = []
	const verified: ImageReference[] = []
	return {
		puts,
		verified,
		put(dataUrl, mimeType) {
			puts.push({ dataUrl, mimeType })
			return REFERENCE
		},
		read() {
			return 'data:image/png;base64,AAAA'
		},
		has() {
			return true
		},
		verify(reference) {
			verified.push(reference)
		},
		validate() {},
	}
}

interface RecordingProcessor extends ImageProcessor {
	readonly policies: ImageProcessPolicy[]
}

function createProcessor(result: ProcessedImageResult): RecordingProcessor {
	const policies: ImageProcessPolicy[] = []
	return {
		policies,
		async processImage(_bytes, policy) {
			policies.push(policy)
			return result
		},
	}
}

const successResult: ProcessedImageResult = {
	kind: 'success',
	dataUrl: 'data:image/png;base64,AAAA',
	mimeType: 'image/png',
	width: 10,
	height: 20,
	originalWidth: 100,
	originalHeight: 200,
	originalFormat: 'png',
	resized: true,
	detail: 'high',
}

interface HandlerInput {
	supportsImageInput?: boolean
	maxToolOutputChars?: number
	processor?: ImageProcessor
	store?: RecordingStore
	resolvePath?: (pathValue: string) => PathResolution
	readFileBytes?: (absolutePath: string, displayPath: string) => ReadImageFileResult
}

function buildHandler(input: HandlerInput = {}) {
	const store = input.store ?? createRecordingStore()
	const resolvePath = input.resolvePath ?? ((pathValue: string): PathResolution => ({ ok: true, path: { absolute: `/ws/${pathValue}`, relative: pathValue } }))
	const readFileBytes = input.readFileBytes ?? (() => ({ ok: true, bytes: new Uint8Array([1, 2, 3]) }))
	const handler = createViewImageHandler(
		{
			workspaceRoot: '/ws',
			supportsImageInput: input.supportsImageInput ?? true,
			maxToolOutputChars: input.maxToolOutputChars ?? 40_000,
		},
		{
			resolvePath,
			readFileBytes,
			imageProcessor: input.processor ?? createProcessor(successResult),
			imageStore: store,
		},
	)
	return { handler, store }
}

describe('view_image', () => {
	test('returns a summary and stores and verifies the processed image', async () => {
		const processor = createProcessor(successResult)
		const store = createRecordingStore()
		const { handler } = buildHandler({ processor, store })

		const result = await handler({ path: 'img.png' })

		expect(result).toEqual({
			kind: 'success',
			data: {
				path: 'img.png',
				width: 10,
				height: 20,
				originalWidth: 100,
				originalHeight: 200,
				originalFormat: 'png',
				resized: true,
				approximateTokens: 1,
			},
			images: [{ reference: REFERENCE, dataUrl: 'data:image/png;base64,AAAA', detail: 'high' }],
		})
		expect(store.puts).toEqual([{ dataUrl: 'data:image/png;base64,AAAA', mimeType: 'image/png' }])
		expect(store.verified).toEqual([REFERENCE])
		if (result.kind === 'success') expect(JSON.stringify(result.data)).not.toContain('base64')
	})

	test('passes the token-budget-derived edge and processor bounds', async () => {
		const processor = createProcessor(successResult)
		const { handler } = buildHandler({ processor, maxToolOutputChars: 40_000 })

		await handler({ path: 'img.png' })

		const policy = processor.policies[0]
		expect(policy).toEqual({
			maxEdge: maxEdgeForTokenBudget(imageTokenBudget(40_000)),
			maxPixels: MAX_IMAGE_DECODE_PIXELS,
			maxInputBytes: MAX_IMAGE_INPUT_BYTES,
			detail: 'high',
		})
	})

	test('reports unavailable before path resolution or reading when the model does not accept image input', async () => {
		let resolved = false
		let read = false
		const processor = createProcessor(successResult)
		const { handler } = buildHandler({
			supportsImageInput: false,
			processor,
			resolvePath: () => {
				resolved = true
				return { ok: true, path: { absolute: '/ws/img.png', relative: 'img.png' } }
			},
			readFileBytes: () => {
				read = true
				return { ok: true, bytes: new Uint8Array() }
			},
		})

		const result = await handler({ path: 'img.png' })

		expect(result.kind).toBe('unavailable')
		expect(resolved).toBe(false)
		expect(read).toBe(false)
		expect(processor.policies).toHaveLength(0)
		if (result.kind === 'unavailable') expect(result.message).toContain('ORCHESTRATOR_SUPPORTS_IMAGE_INPUT')
	})

	test('reports unavailable before path resolution or reading when the processor runtime is absent', async () => {
		let resolved = false
		let read = false
		const processor: ImageProcessor = { ...createProcessor(successResult), runtimeAvailable: () => false }
		const { handler } = buildHandler({
			processor,
			resolvePath: () => {
				resolved = true
				return { ok: true, path: { absolute: '/ws/img.png', relative: 'img.png' } }
			},
			readFileBytes: () => {
				read = true
				return { ok: true, bytes: new Uint8Array() }
			},
		})

		const result = await handler({ path: 'img.png' })

		expect(result.kind).toBe('unavailable')
		expect(resolved).toBe(false)
		expect(read).toBe(false)
		if (result.kind === 'unavailable') expect(result.message).toContain('Bun.Image')
	})

	test('rejects a missing or empty path before resolving it', async () => {
		let resolved = false
		const { handler } = buildHandler({
			resolvePath: () => {
				resolved = true
				return { ok: true, path: { absolute: '/ws/x', relative: 'x' } }
			},
		})

		const missing = await handler({})
		const empty = await handler({ path: '' })

		expect(missing.kind).toBe('invalid_arguments')
		expect(empty.kind).toBe('invalid_arguments')
		expect(resolved).toBe(false)
	})

	test('returns the path resolver failure unchanged', async () => {
		const denial = createToolError('permission_denied', 'Path escapes the workspace: ../secret.png')
		const { handler } = buildHandler({ resolvePath: () => ({ ok: false, error: denial }) })

		const result = await handler({ path: '../secret.png' })

		expect(result).toEqual(denial)
	})

	test('returns a read failure such as the input byte cap', async () => {
		const tooLarge = createToolError('tool_budget_exceeded', 'Image is too large')
		const { handler } = buildHandler({ readFileBytes: () => ({ ok: false, error: tooLarge }) })

		const result = await handler({ path: 'huge.png' })

		expect(result).toEqual(tooLarge)
	})

	test('surfaces a store put failure rather than swallowing it', async () => {
		const store = { ...createRecordingStore(), put: () => { throw new Error('store put failed') } }
		const { handler } = buildHandler({ store })

		await expect(handler({ path: 'img.png' })).rejects.toThrow('store put failed')
	})

	test('surfaces a store verify failure rather than swallowing it', async () => {
		const store = { ...createRecordingStore(), verify: () => { throw new Error('store verify failed') } }
		const { handler } = buildHandler({ store })

		await expect(handler({ path: 'img.png' })).rejects.toThrow('store verify failed')
	})

	const failureCases: Array<{ failure: ProcessedImageFailure; kind: ToolResult['kind'] }> = [
		{ failure: { kind: 'too_large', message: 'too big' }, kind: 'tool_budget_exceeded' },
		{ failure: { kind: 'unsupported_format', message: 'odd format' }, kind: 'invalid_arguments' },
		{ failure: { kind: 'invalid_image', message: 'broken bytes' }, kind: 'invalid_arguments' },
		{ failure: { kind: 'unsupported_runtime', message: 'no Bun.Image' }, kind: 'unavailable' },
	]

	for (const { failure, kind } of failureCases) {
		test(`maps processor ${failure.kind} to ${kind}`, async () => {
			const { handler } = buildHandler({ processor: createProcessor(failure) })

			const result = await handler({ path: 'img.png' })

			expect(result).toEqual({ kind, message: failure.message, details: undefined })
		})
	}
})
