import { describe, expect, test } from 'bun:test'
import type { CapturedImage, ImageAttachment } from './types.js'
import { isCapturedImage, isImageAttachment, isImageReference, isLoggedImageReference, isMessage } from './message-validation.ts'
import { MAX_IMAGES_PER_MESSAGE } from './images/image-reference.js'

const reference = { sha256: 'a'.repeat(64), mimeType: 'image/png' as const, width: 10, height: 20 }
const attachment: ImageAttachment = { reference, detail: 'auto' }
const captured: CapturedImage = { reference, dataUrl: 'data:image/png;base64,AAAA', detail: 'auto' }

describe('isImageReference', () => {
	test('accepts a strict reference and rejects malformed shas, mime types, and dimensions', () => {
		expect(isImageReference(reference)).toBe(true)
		expect(isImageReference({ ...reference, sha256: 'A'.repeat(64) })).toBe(false)
		expect(isImageReference({ ...reference, sha256: 'abc' })).toBe(false)
		expect(isImageReference({ ...reference, mimeType: 'image/svg+xml' })).toBe(false)
		expect(isImageReference({ ...reference, width: -1 })).toBe(false)
		expect(isImageReference({ ...reference, height: 1.5 })).toBe(false)
		expect(isImageReference({ ...reference, extra: true })).toBe(false)
	})
})

describe('isImageAttachment', () => {
	test('accepts a refs-only attachment with optional valid detail', () => {
		expect(isImageAttachment(attachment)).toBe(true)
		expect(isImageAttachment({ reference })).toBe(true)
	})

	test('rejects a persisted dataUrl or an invalid detail', () => {
		expect(isImageAttachment({ ...attachment, dataUrl: 'data:image/png;base64,AAAA' })).toBe(false)
		expect(isImageAttachment({ ...attachment, detail: 'ultra' })).toBe(false)
		expect(isImageAttachment({ reference: { sha256: 'abc' } })).toBe(false)
	})
})

describe('isCapturedImage', () => {
	test('accepts a captured image carrying bytes and rejects a missing data URL', () => {
		expect(isCapturedImage(captured)).toBe(true)
		expect(isCapturedImage({ ...captured, dataUrl: '' })).toBe(false)
		expect(isCapturedImage({ reference })).toBe(false)
		expect(isCapturedImage({ ...captured, reference: { sha256: 'abc' } })).toBe(false)
	})
})

describe('isMessage images', () => {
	test('accepts a message with zero or more valid refs', () => {
		expect(isMessage({ role: 'user', content: 'hi', images: [] })).toBe(true)
		expect(isMessage({ role: 'user', content: 'hi', images: [attachment] })).toBe(true)
	})

	test('rejects a non-array images field, an invalid entry, or a captured dataUrl', () => {
		expect(isMessage({ role: 'user', content: 'hi', images: 'nope' })).toBe(false)
		expect(isMessage({ role: 'user', content: 'hi', images: [attachment, { reference: { sha256: 'abc' } }] })).toBe(false)
		expect(isMessage({ role: 'user', content: 'hi', images: [captured] })).toBe(false)
	})
})

describe('isLoggedImageReference', () => {
	test('accepts a reference wrapper with optional detail and rejects a flat reference', () => {
		expect(isLoggedImageReference({ reference })).toBe(true)
		expect(isLoggedImageReference({ reference, detail: 'high' })).toBe(true)
		expect(isLoggedImageReference(reference)).toBe(false)
		expect(isLoggedImageReference({ reference, detail: 'ultra' })).toBe(false)
		expect(isLoggedImageReference({ reference, extra: true })).toBe(false)
	})
})

describe('per-message image cap', () => {
	test('accepts exactly the cap and rejects one more', () => {
		const images = Array.from({ length: MAX_IMAGES_PER_MESSAGE }, () => attachment)
		expect(isMessage({ role: 'user', content: 'hi', images })).toBe(true)
		expect(isMessage({ role: 'user', content: 'hi', images: [...images, attachment] })).toBe(false)
	})
})
