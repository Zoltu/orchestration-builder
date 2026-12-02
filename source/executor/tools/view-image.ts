import * as fs from 'node:fs'
import * as path from 'node:path'
import { createToolError } from '../errors.js'
import { estimateImageTokens } from '../images/image-estimate.js'
import { MAX_IMAGE_DECODE_PIXELS, MAX_IMAGE_INPUT_BYTES, imageTokenBudget, maxEdgeForTokenBudget } from '../images/image-policy.js'
import { IMAGE_RUNTIME_UNAVAILABLE_MESSAGE, type ImageProcessor, type ProcessedImageFailure } from '../images/image-processor.js'
import type { ImageStore } from '../images/image-store.js'
import { nodePathFilesystem, resolveWithinWorkspace, type PathResolution } from '../workspace-path.js'
import { wrapIoError } from './shared.js'
import type { ToolHandler } from './tool-dispatch.js'

export interface ViewImageConfig {
	workspaceRoot: string
	supportsImageInput: boolean
	maxToolOutputChars: number
}

export type ReadImageFileResult = { ok: true; bytes: Uint8Array } | { ok: false; error: ReturnType<typeof createToolError> }

export interface ViewImageDependencies {
	resolvePath(pathValue: string): PathResolution
	readFileBytes(absolutePath: string, displayPath: string): ReadImageFileResult
	imageProcessor: ImageProcessor
	imageStore: ImageStore
}

export interface ViewImageSummary {
	path: string
	width: number
	height: number
	originalWidth: number
	originalHeight: number
	originalFormat: string
	resized: boolean
	approximateTokens: number
}

function tooLargeReadError(byteCount: number, displayPath: string): ReturnType<typeof createToolError> {
	return createToolError('tool_budget_exceeded', `Image ${displayPath} is ${byteCount} bytes, larger than the ${MAX_IMAGE_INPUT_BYTES}-byte view_image input limit`)
}

function processorFailureResult(failure: ProcessedImageFailure): ReturnType<typeof createToolError> {
	if (failure.kind === 'too_large') return createToolError('tool_budget_exceeded', failure.message)
	if (failure.kind === 'unsupported_runtime') return createToolError('unavailable', failure.message)
	return createToolError('invalid_arguments', failure.message)
}

const IMAGE_INPUT_UNAVAILABLE_MESSAGE = 'The configured model does not support image input: set "model"."supportsImageInput" to true in deployment.json (or ORCHESTRATOR_SUPPORTS_IMAGE_INPUT=true) for a model that accepts images'

export function createViewImageHandler(config: ViewImageConfig, dependencies: ViewImageDependencies): ToolHandler {
	return async (args) => {
		const pathValue = args['path']
		if (typeof pathValue !== 'string' || pathValue === '') return createToolError('invalid_arguments', 'path must be a non-empty string')
		if (!config.supportsImageInput) return createToolError('unavailable', IMAGE_INPUT_UNAVAILABLE_MESSAGE)
		if (dependencies.imageProcessor.runtimeAvailable?.() === false) return createToolError('unavailable', IMAGE_RUNTIME_UNAVAILABLE_MESSAGE)
		const resolution = dependencies.resolvePath(pathValue)
		if (!resolution.ok) return resolution.error
		const read = dependencies.readFileBytes(resolution.path.absolute, resolution.path.relative)
		if (!read.ok) return read.error
		const budget = imageTokenBudget(config.maxToolOutputChars)
		const maxEdge = maxEdgeForTokenBudget(budget)
		const processed = await dependencies.imageProcessor.processImage(read.bytes, {
			maxEdge,
			maxPixels: MAX_IMAGE_DECODE_PIXELS,
			maxInputBytes: MAX_IMAGE_INPUT_BYTES,
			detail: 'high',
		})
		if (processed.kind !== 'success') return processorFailureResult(processed)
		const reference = dependencies.imageStore.put(processed.dataUrl, processed.mimeType)
		dependencies.imageStore.verify(reference)
		const summary: ViewImageSummary = {
			path: resolution.path.relative,
			width: processed.width,
			height: processed.height,
			originalWidth: processed.originalWidth,
			originalHeight: processed.originalHeight,
			originalFormat: processed.originalFormat,
			resized: processed.resized,
			approximateTokens: estimateImageTokens(processed.width, processed.height),
		}
		return {
			kind: 'success',
			data: summary,
			images: [{ reference, dataUrl: processed.dataUrl, detail: 'high' }],
		}
	}
}

function createNodeImageFileReader(): (absolutePath: string, displayPath: string) => ReadImageFileResult {
	return (absolutePath, displayPath) => {
		let descriptor: number
		try {
			// O_NOFOLLOW refuses a final-symlink swap after resolution, and the bounded read below contains a file that grows after fstat.
			descriptor = fs.openSync(absolutePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
		} catch (error) {
			return { ok: false, error: wrapIoError(error, `Cannot read file: ${displayPath}`) }
		}
		try {
			const stats = fs.fstatSync(descriptor)
			if (!stats.isFile()) return { ok: false, error: createToolError('invalid_arguments', `Not a regular file: ${displayPath}`) }
			if (stats.size > MAX_IMAGE_INPUT_BYTES) return { ok: false, error: tooLargeReadError(stats.size, displayPath) }
			const buffer = Buffer.allocUnsafe(MAX_IMAGE_INPUT_BYTES + 1)
			let bytesRead = 0
			while (bytesRead < buffer.length) {
				const bytesThisRead = fs.readSync(descriptor, buffer, bytesRead, buffer.length - bytesRead, bytesRead)
				if (bytesThisRead === 0) break
				bytesRead += bytesThisRead
			}
			if (bytesRead > MAX_IMAGE_INPUT_BYTES) return { ok: false, error: tooLargeReadError(bytesRead, displayPath) }
			return { ok: true, bytes: buffer.subarray(0, bytesRead) }
		} catch (error) {
			return { ok: false, error: wrapIoError(error, `Cannot read file: ${displayPath}`) }
		} finally {
			fs.closeSync(descriptor)
		}
	}
}

export function createViewImageTool(config: ViewImageConfig, leaves: { imageProcessor: ImageProcessor; imageStore: ImageStore }): ToolHandler {
	const resolvedRoot = path.resolve(config.workspaceRoot)
	return createViewImageHandler(config, {
		resolvePath: (pathValue) => resolveWithinWorkspace(pathValue, resolvedRoot, nodePathFilesystem),
		readFileBytes: createNodeImageFileReader(),
		imageProcessor: leaves.imageProcessor,
		imageStore: leaves.imageStore,
	})
}
