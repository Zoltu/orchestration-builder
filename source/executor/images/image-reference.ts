import type { ImageDetail, ImageReference } from '../types.js'
import { isObject } from '../validation.js'

export const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

export type KnownImageMimeType = (typeof IMAGE_MIME_TYPES)[number]

export const MAX_IMAGE_DIMENSION = 100_000
export const MAX_IMAGE_PIXELS = 64_000_000
// The OpenAI Responses image_url cap, including the data: prefix.
export const MAX_IMAGE_DATA_URL_CHARS = 20_971_520
// Conservative so the complete data URL always fits MAX_IMAGE_DATA_URL_CHARS.
export const MAX_IMAGE_DECODED_BYTES = 15_000_000
export const MAX_IMAGE_ENCODED_BYTES = Math.ceil(MAX_IMAGE_DECODED_BYTES / 3) * 4
// Per-message and per-request volume bounds. Aggregate encoded bytes are not counted in context estimates yet.
export const MAX_IMAGES_PER_MESSAGE = 20
export const MAX_IMAGES_PER_REQUEST = 100

export const IMAGE_DETAILS: readonly ImageDetail[] = ['auto', 'low', 'high', 'original']

const IMAGE_EXTENSIONS: ReadonlyMap<string, string> = new Map([
	['image/png', 'png'],
	['image/jpeg', 'jpg'],
	['image/webp', 'webp'],
	['image/gif', 'gif'],
])

const REFERENCE_KEYS: ReadonlySet<string> = new Set(['sha256', 'mimeType', 'width', 'height'])
const SHA256_PATTERN = /^[0-9a-f]{64}$/

export function isKnownImageMimeType(value: unknown): value is KnownImageMimeType {
	return typeof value === 'string' && IMAGE_MIME_TYPES.some((mimeType) => mimeType === value)
}

export function isImageDetail(value: unknown): value is ImageDetail {
	return typeof value === 'string' && IMAGE_DETAILS.some((detail) => detail === value)
}

export function imageExtensionForMimeType(mimeType: string): string {
	const extension = IMAGE_EXTENSIONS.get(mimeType)
	if (extension === undefined) throw new Error(`unsupported image mime type: ${mimeType}`)
	return extension
}

export function dimensionsWithinLimits(width: number, height: number): boolean {
	if (!Number.isInteger(width) || !Number.isInteger(height)) return false
	if (width <= 0 || height <= 0) return false
	if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) return false
	return width * height <= MAX_IMAGE_PIXELS
}

export function assertDimensionsWithinLimits(width: number, height: number): void {
	if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw new Error('image dimensions must be positive integers')
	if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) throw new Error(`image dimensions exceed the ${MAX_IMAGE_DIMENSION}-pixel limit`)
	if (width * height > MAX_IMAGE_PIXELS) throw new Error(`image pixel count exceeds the ${MAX_IMAGE_PIXELS}-pixel limit`)
}

export function isImageReference(value: unknown): value is ImageReference {
	if (!isObject(value)) return false
	for (const key of Object.keys(value)) {
		if (!REFERENCE_KEYS.has(key)) return false
	}
	if (typeof value['sha256'] !== 'string' || !SHA256_PATTERN.test(value['sha256'])) return false
	if (!isKnownImageMimeType(value['mimeType'])) return false
	const width = value['width']
	const height = value['height']
	if (typeof width !== 'number' || typeof height !== 'number') return false
	return dimensionsWithinLimits(width, height)
}
