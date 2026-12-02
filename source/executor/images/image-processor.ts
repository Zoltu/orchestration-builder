import { imageDataUrlWithinLimits, measureImageDataUrl } from './image-reference.js'
import type { ImageDetail } from '../types.js'

export const IMAGE_RUNTIME_UNAVAILABLE_MESSAGE = 'Bun.Image is unavailable; image processing requires Bun 1.3.14 or newer'

export type ImageProcessFailureKind = 'too_large' | 'unsupported_format' | 'invalid_image' | 'unsupported_runtime'

export type AcceptedImageFormat = 'png' | 'jpeg' | 'webp' | 'gif'

export interface ImageProcessPolicy {
	maxEdge: number
	maxPixels: number
	maxInputBytes: number
	detail: ImageDetail
}

export interface ProcessedImageSuccess {
	kind: 'success'
	dataUrl: string
	mimeType: string
	width: number
	height: number
	originalWidth: number
	originalHeight: number
	originalFormat: AcceptedImageFormat
	resized: boolean
	detail: ImageDetail
}

export interface ProcessedImageFailure {
	kind: ImageProcessFailureKind
	message: string
}

export type ProcessedImageResult = ProcessedImageSuccess | ProcessedImageFailure

export interface ImageProcessor {
	// Optional so small fakes and alternative runtimes need not advertise a capability; a processor that reports false is rejected before any file is read.
	runtimeAvailable?(): boolean
	processImage(bytes: Uint8Array, policy: ImageProcessPolicy): Promise<ProcessedImageResult>
}

const JPEG_QUALITY = 85

export function encodedImageSizeFailure(dataUrl: string): ProcessedImageFailure | undefined {
	const size = measureImageDataUrl(dataUrl)
	if (size === undefined) return { kind: 'invalid_image', message: 'the encoded image is not a data URL' }
	if (imageDataUrlWithinLimits(dataUrl)) return undefined
	return { kind: 'too_large', message: `encoded image is ${size.base64Length} base64 characters and ${size.decodedBytes} decoded bytes, beyond the provider size limits` }
}

function acceptedFormatOf(format: string): AcceptedImageFormat | undefined {
	if (format === 'png') return 'png'
	if (format === 'jpeg') return 'jpeg'
	if (format === 'webp') return 'webp'
	if (format === 'gif') return 'gif'
	return undefined
}

function imageErrorCodeOf(error: unknown): string | undefined {
	if (typeof error !== 'object' || error === null) return undefined
	if (!('code' in error)) return undefined
	return typeof error.code === 'string' ? error.code : undefined
}

function messageOf(error: unknown, fallback: string): string {
	return error instanceof Error && error.message !== '' ? error.message : fallback
}

function failureForImageError(error: unknown): ProcessedImageFailure {
	const code = imageErrorCodeOf(error)
	if (code === 'ERR_IMAGE_TOO_MANY_PIXELS') return { kind: 'too_large', message: messageOf(error, 'image exceeds the pixel limit') }
	if (code === 'ERR_IMAGE_FORMAT_UNSUPPORTED') return { kind: 'unsupported_format', message: messageOf(error, 'unsupported image format') }
	return { kind: 'invalid_image', message: messageOf(error, 'the image could not be decoded') }
}

export function createBunImageProcessor(): ImageProcessor {
	return {
		runtimeAvailable() {
			return typeof Bun.Image === 'function'
		},
		async processImage(bytes, policy) {
			if (bytes.length > policy.maxInputBytes) {
				return { kind: 'too_large', message: `image is ${bytes.length} bytes, larger than the ${policy.maxInputBytes}-byte input limit` }
			}
			if (typeof Bun.Image !== 'function') {
				return { kind: 'unsupported_runtime', message: IMAGE_RUNTIME_UNAVAILABLE_MESSAGE }
			}
			try {
				const image = new Bun.Image(bytes, { maxPixels: policy.maxPixels, autoOrient: true })
				const metadata = await image.metadata()
				const originalFormat = acceptedFormatOf(metadata.format)
				if (originalFormat === undefined) {
					return { kind: 'unsupported_format', message: `unsupported image format: ${metadata.format}` }
				}
				const resized = Math.max(metadata.width, metadata.height) > policy.maxEdge
				if (resized) image.resize(policy.maxEdge, policy.maxEdge, { fit: 'inside', withoutEnlargement: true })
				const sourceIsJpeg = originalFormat === 'jpeg'
				if (sourceIsJpeg) image.jpeg({ quality: JPEG_QUALITY })
				else image.png()
				const dataUrl = await image.dataurl()
				const sizeFailure = encodedImageSizeFailure(dataUrl)
				if (sizeFailure !== undefined) return sizeFailure
				if (image.width <= 0 || image.height <= 0) {
					return { kind: 'invalid_image', message: 'the encoded image has no output dimensions' }
				}
				return {
					kind: 'success',
					dataUrl,
					mimeType: sourceIsJpeg ? 'image/jpeg' : 'image/png',
					width: image.width,
					height: image.height,
					originalWidth: metadata.width,
					originalHeight: metadata.height,
					originalFormat,
					resized,
					detail: policy.detail,
				}
			} catch (error) {
				return failureForImageError(error)
			}
		},
	}
}
