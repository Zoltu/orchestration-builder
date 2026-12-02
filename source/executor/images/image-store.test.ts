import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import * as path from 'node:path'
import type { ImageReference } from '../types.js'
import {
	imageDataUrlWithinLimits,
	imageExtensionForMimeType,
	isImageReference,
	MAX_IMAGE_DATA_URL_CHARS,
	MAX_IMAGE_DECODED_BYTES,
	MAX_IMAGE_DIMENSION,
	MAX_IMAGE_ENCODED_BYTES,
} from './image-reference.js'
import {
	assertPathWithinDirectory,
	dataUrlLengthWithinLimit,
	imagePathForReference,
	imageStoreDirectoryForRunsBase,
	parseDataUrl,
	parseImageDataUrl,
	readImageDimensions,
	toDataUrl,
	verifyImageBytes,
} from './image-store.js'
import { uniqueImageReferences } from './image-references.js'

const SHA = 'a'.repeat(64)
const VALID_REFERENCE: ImageReference = { sha256: SHA, mimeType: 'image/png', width: 320, height: 200 }

function pngWithDimensions(width: number, height: number): Uint8Array {
	const bytes = new Uint8Array(24)
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
	bytes[11] = 13
	bytes.set([0x49, 0x48, 0x44, 0x52], 12)
	bytes[16] = (width >>> 24) & 0xff
	bytes[17] = (width >>> 16) & 0xff
	bytes[18] = (width >>> 8) & 0xff
	bytes[19] = width & 0xff
	bytes[20] = (height >>> 24) & 0xff
	bytes[21] = (height >>> 16) & 0xff
	bytes[22] = (height >>> 8) & 0xff
	bytes[23] = height & 0xff
	return bytes
}

function gifWithDimensions(signature: string, width: number, height: number): Uint8Array {
	const bytes = new Uint8Array(10)
	bytes.set([...signature].map((character) => character.charCodeAt(0)))
	bytes[6] = width & 0xff
	bytes[7] = (width >>> 8) & 0xff
	bytes[8] = height & 0xff
	bytes[9] = (height >>> 8) & 0xff
	return bytes
}

function jpegWithOversizedSegment(): Uint8Array {
	return Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10])
}

function webpWithOversizedChunk(): Uint8Array {
	const bytes = new Uint8Array(24)
	bytes.set([0x52, 0x49, 0x46, 0x46], 0)
	bytes.set([0x57, 0x45, 0x42, 0x50], 8)
	bytes.set([0x56, 0x50, 0x38, 0x58], 12)
	bytes[16] = 100
	return bytes
}

describe('isImageReference', () => {
	test('accepts a strict, normalized reference', () => {
		expect(isImageReference(VALID_REFERENCE)).toBe(true)
	})

	test('rejects malformed shas, path-like shas, and unknown mime types', () => {
		const malformed = [
			{ ...VALID_REFERENCE, sha256: 'A'.repeat(64) },
			{ ...VALID_REFERENCE, sha256: 'a'.repeat(63) },
			{ ...VALID_REFERENCE, sha256: '../'.repeat(20) },
			{ ...VALID_REFERENCE, sha256: `/${'a'.repeat(63)}` },
			{ ...VALID_REFERENCE, mimeType: 'image/svg+xml' },
			{ ...VALID_REFERENCE, mimeType: 'text/plain' },
		]
		for (const reference of malformed) expect(isImageReference(reference)).toBe(false)
	})

	test('accepts the processor edge and rejects larger or over-budget dimensions', () => {
		expect(isImageReference({ ...VALID_REFERENCE, width: MAX_IMAGE_DIMENSION, height: MAX_IMAGE_DIMENSION })).toBe(true)
		const malformed = [
			{ ...VALID_REFERENCE, width: 0 },
			{ ...VALID_REFERENCE, height: -1 },
			{ ...VALID_REFERENCE, width: MAX_IMAGE_DIMENSION + 1 },
			{ ...VALID_REFERENCE, width: 100_001 },
			{ ...VALID_REFERENCE, width: MAX_IMAGE_DIMENSION, height: MAX_IMAGE_DIMENSION + 1 },
			{ ...VALID_REFERENCE, width: 1.5 },
		]
		for (const reference of malformed) expect(isImageReference(reference)).toBe(false)
	})

	test('rejects extra fields, including a stray dataUrl', () => {
		expect(isImageReference({ ...VALID_REFERENCE, dataUrl: 'data:image/png;base64,AAAA' })).toBe(false)
		expect(isImageReference({ ...VALID_REFERENCE, extra: true })).toBe(false)
	})
})

describe('imageStoreDirectoryForRunsBase', () => {
	test('resolves the one workspace-global directory shared by every run', () => {
		const runsBase = '/workspace/.orchestration/runs'
		expect(imageStoreDirectoryForRunsBase(runsBase)).toBe(path.resolve('/workspace/.orchestration/images'))
		expect(imageStoreDirectoryForRunsBase(runsBase)).toBe(imageStoreDirectoryForRunsBase(runsBase))
	})
})

describe('imageExtensionForMimeType', () => {
	test('maps the four supported image types to their file extensions', () => {
		expect(imageExtensionForMimeType('image/png')).toBe('png')
		expect(imageExtensionForMimeType('image/jpeg')).toBe('jpg')
		expect(imageExtensionForMimeType('image/webp')).toBe('webp')
		expect(imageExtensionForMimeType('image/gif')).toBe('gif')
	})

	test('rejects unsupported mime types', () => {
		expect(() => imageExtensionForMimeType('image/svg+xml')).toThrow('unsupported image mime type')
	})
})

describe('path containment', () => {
	test('resolves a validated reference to a direct child of the store', () => {
		expect(imagePathForReference('/store/images', VALID_REFERENCE)).toBe(path.resolve('/store/images', `${SHA}.png`))
	})

	test('rejects a target outside the store directory', () => {
		expect(() => assertPathWithinDirectory('/store/images', '/store/other/image.png')).toThrow('escapes the image store')
		expect(() => assertPathWithinDirectory('/store/images', '/store/images/../secret.png')).toThrow('escapes the image store')
	})
})

describe('parseDataUrl', () => {
	test('splits a base64 data URL into its mime type and payload', () => {
		expect(parseDataUrl('data:image/png;base64,AAAA')).toEqual({ mimeType: 'image/png', base64: 'AAAA' })
	})

	test('rejects malformed data URLs', () => {
		const malformed = [
			'image/png;base64,AAAA',
			'data:image/png,AAAA',
			'data:;base64,AAAA',
			'data:image/png;base64,',
			'data:image/png;base64,AAA',
			'data:image/png;base64,not base64!',
		]
		for (const dataUrl of malformed) {
			expect(() => parseDataUrl(dataUrl)).toThrow()
		}
	})

	test('enforces the provider data-URL character cap at the boundary', () => {
		expect(dataUrlLengthWithinLimit(MAX_IMAGE_DATA_URL_CHARS)).toBe(true)
		expect(dataUrlLengthWithinLimit(MAX_IMAGE_DATA_URL_CHARS + 1)).toBe(false)
		expect(() => parseDataUrl('x'.repeat(MAX_IMAGE_DATA_URL_CHARS + 1))).toThrow('provider limit')
	})

	test('enforces the shared encoded and decoded size caps at their boundaries', () => {
		const prefix = 'data:image/png;base64,'
		const atEncodedCap = prefix + 'A'.repeat(MAX_IMAGE_ENCODED_BYTES)
		const overEncodedCap = prefix + 'A'.repeat(MAX_IMAGE_ENCODED_BYTES + 4)
		expect(imageDataUrlWithinLimits(atEncodedCap)).toBe(true)
		expect(imageDataUrlWithinLimits(overEncodedCap)).toBe(false)
		expect(Math.floor((MAX_IMAGE_ENCODED_BYTES * 3) / 4)).toBe(MAX_IMAGE_DECODED_BYTES)
	})
})

describe('toDataUrl and parseImageDataUrl', () => {
	test('round-trips bytes through a base64 data URL', () => {
		const bytes = pngWithDimensions(2, 3)
		const dataUrl = toDataUrl('image/png', bytes)
		expect(dataUrl.startsWith('data:image/png;base64,')).toBe(true)
		const parsed = parseImageDataUrl(dataUrl)
		expect(parsed.mimeType).toBe('image/png')
		expect(parsed.bytes).toEqual(Buffer.from(bytes))
	})
})

describe('verifyImageBytes', () => {
	test('rejects a hash mismatch', () => {
		expect(() => verifyImageBytes(VALID_REFERENCE, pngWithDimensions(320, 200))).toThrow('failed its content check')
	})

	test('rejects a dimension mismatch for matching bytes', () => {
		const bytes = pngWithDimensions(320, 200)
		const sha256 = createHash('sha256').update(bytes).digest('hex')
		expect(() => verifyImageBytes({ sha256, mimeType: 'image/png', width: 321, height: 200 }, bytes)).toThrow('does not match its reference dimensions')
	})
})

describe('readImageDimensions', () => {
	test('reads PNG dimensions from the IHDR header', () => {
		expect(readImageDimensions(pngWithDimensions(320, 200), 'image/png')).toEqual({ width: 320, height: 200 })
	})

	test('rejects PNG headers with a bad IHDR length or type', () => {
		const badLength = pngWithDimensions(320, 200)
		badLength[11] = 12
		expect(() => readImageDimensions(badLength, 'image/png')).toThrow('IHDR length')
		const badType = pngWithDimensions(320, 200)
		badType[12] = 0x58
		expect(() => readImageDimensions(badType, 'image/png')).toThrow('IHDR chunk')
	})

	test('accepts only GIF87a/GIF89a signatures', () => {
		expect(readImageDimensions(gifWithDimensions('GIF89a', 20, 10), 'image/gif')).toEqual({ width: 20, height: 10 })
		expect(() => readImageDimensions(gifWithDimensions('GIF88a', 20, 10), 'image/gif')).toThrow('GIF87a/GIF89a')
	})

	test('rejects a JPEG segment that exceeds the image bounds', () => {
		expect(() => readImageDimensions(jpegWithOversizedSegment(), 'image/jpeg')).toThrow('segment exceeds image bounds')
	})

	test('rejects a WebP chunk that exceeds the image bounds', () => {
		expect(() => readImageDimensions(webpWithOversizedChunk(), 'image/webp')).toThrow('chunk exceeds image bounds')
	})

	test('rejects zero and oversized dimensions consistently', () => {
		expect(() => readImageDimensions(pngWithDimensions(0, 10), 'image/png')).toThrow('positive integers')
		expect(() => readImageDimensions(pngWithDimensions(100_001, 10), 'image/png')).toThrow('dimension')
	})
})

describe('uniqueImageReferences', () => {
	test('deduplicates by sha256 while preserving first-seen order and detail', () => {
		const other: ImageReference = { ...VALID_REFERENCE, sha256: 'b'.repeat(64) }
		expect(uniqueImageReferences([
			{ reference: VALID_REFERENCE, detail: 'high' },
			{ reference: other },
			{ reference: VALID_REFERENCE, detail: 'low' },
		])).toEqual([
			{ reference: VALID_REFERENCE, detail: 'high' },
			{ reference: other },
		])
	})
})
