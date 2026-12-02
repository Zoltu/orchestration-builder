import { describe, expect, test } from 'bun:test'

import { createBunImageProcessor, encodedImageSizeFailure } from './image-processor.js'
import { MAX_IMAGE_ENCODED_BYTES } from './image-reference.js'

// A 1x1 transparent PNG. The processor tests only need a valid header and decodable pixels.
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const TINY_GIF_BASE64 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

function tinyPngBytes(): Uint8Array {
	return new Uint8Array(Buffer.from(TINY_PNG_BASE64, 'base64'))
}

function tinyGifBytes(): Uint8Array {
	return new Uint8Array(Buffer.from(TINY_GIF_BASE64, 'base64'))
}

async function twoByTwoPngBytes(): Promise<Uint8Array> {
	return new Bun.Image(tinyPngBytes()).resize(2, 2).png().bytes()
}

function policy(overrides: Partial<{ maxEdge: number; maxPixels: number; maxInputBytes: number }> = {}) {
	return { maxEdge: 64, maxPixels: 1000, maxInputBytes: 1024 * 1024, detail: 'high' as const, ...overrides }
}

describe('createBunImageProcessor', () => {
	test('rejects oversized input before decoding', async () => {
		const processor = createBunImageProcessor()
		const result = await processor.processImage(new Uint8Array(11), policy({ maxInputBytes: 10 }))
		expect(result).toEqual({ kind: 'too_large', message: 'image is 11 bytes, larger than the 10-byte input limit' })
	})

	test('reports a typed unavailable result when the runtime lacks Bun.Image', async () => {
		if (typeof Bun.Image === 'function') return
		const processor = createBunImageProcessor()
		expect(processor.runtimeAvailable?.()).toBe(false)
		const result = await processor.processImage(tinyPngBytes(), policy())
		expect(result.kind).toBe('unsupported_runtime')
	})

	test('encoded output beyond the shared store caps is a typed too_large failure', () => {
		const prefix = 'data:image/png;base64,'
		expect(encodedImageSizeFailure(prefix + 'A'.repeat(MAX_IMAGE_ENCODED_BYTES))).toBeUndefined()
		expect(encodedImageSizeFailure(prefix + 'A'.repeat(MAX_IMAGE_ENCODED_BYTES + 4))?.kind).toBe('too_large')
	})

	const runWithImageSupport = test.skipIf(typeof Bun.Image !== 'function')

	runWithImageSupport('processes a tiny PNG and returns a bounded PNG data URL with its dimensions', async () => {
		const processor = createBunImageProcessor()
		const result = await processor.processImage(tinyPngBytes(), policy({ maxEdge: 1, maxPixels: 100 }))
		if (result.kind !== 'success') throw new Error(`expected success, got ${result.kind}: ${result.message}`)
		expect(result.mimeType).toBe('image/png')
		expect(result.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
		expect(result.originalWidth).toBe(1)
		expect(result.originalHeight).toBe(1)
		expect(result.originalFormat).toBe('png')
		expect(result.width).toBe(1)
		expect(result.height).toBe(1)
		expect(result.resized).toBe(false)
		expect(result.detail).toBe('high')
	})

	runWithImageSupport('actually downscales an image when its longest edge exceeds maxEdge', async () => {
		const processor = createBunImageProcessor()
		const result = await processor.processImage(await twoByTwoPngBytes(), policy({ maxEdge: 1 }))
		if (result.kind !== 'success') throw new Error(`expected success, got ${result.kind}: ${result.message}`)
		expect(result.originalWidth).toBe(2)
		expect(result.originalHeight).toBe(2)
		expect(result.width).toBe(1)
		expect(result.height).toBe(1)
		expect(result.resized).toBe(true)
	})

	runWithImageSupport('keeps JPEG input as JPEG output', async () => {
		const jpegBytes = await new Bun.Image(tinyPngBytes()).jpeg({ quality: 85 }).bytes()
		const processor = createBunImageProcessor()
		const result = await processor.processImage(jpegBytes, policy())
		if (result.kind !== 'success') throw new Error(`expected success, got ${result.kind}: ${result.message}`)
		expect(result.originalFormat).toBe('jpeg')
		expect(result.mimeType).toBe('image/jpeg')
		expect(result.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true)
	})

	runWithImageSupport('converts WebP input to PNG output', async () => {
		const webpBytes = await new Bun.Image(tinyPngBytes()).webp({ quality: 80 }).bytes()
		const processor = createBunImageProcessor()
		const result = await processor.processImage(webpBytes, policy())
		if (result.kind !== 'success') throw new Error(`expected success, got ${result.kind}: ${result.message}`)
		expect(result.originalFormat).toBe('webp')
		expect(result.mimeType).toBe('image/png')
		expect(result.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
	})

	runWithImageSupport('converts GIF input to PNG output', async () => {
		const processor = createBunImageProcessor()
		const result = await processor.processImage(tinyGifBytes(), policy())
		if (result.kind !== 'success') throw new Error(`expected success, got ${result.kind}: ${result.message}`)
		expect(result.originalFormat).toBe('gif')
		expect(result.mimeType).toBe('image/png')
		expect(result.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
	})

	runWithImageSupport('maps malformed or truncated input to invalid_image', async () => {
		const processor = createBunImageProcessor()
		const result = await processor.processImage(tinyPngBytes().slice(0, 24), policy())
		expect(result.kind).toBe('invalid_image')
	})

	runWithImageSupport('maps a maxPixels rejection to too_large', async () => {
		const processor = createBunImageProcessor()
		const result = await processor.processImage(await twoByTwoPngBytes(), policy({ maxPixels: 1 }))
		expect(result.kind).toBe('too_large')
	})
})
