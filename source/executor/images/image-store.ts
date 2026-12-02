import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { ImageReference } from '../types.js'
import {
	assertDimensionsWithinLimits,
	imageExtensionForMimeType,
	isImageReference,
	MAX_IMAGE_DATA_URL_CHARS,
	MAX_IMAGE_DECODED_BYTES,
	MAX_IMAGE_ENCODED_BYTES,
} from './image-reference.js'

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

export interface ParsedDataUrl {
	mimeType: string
	base64: string
}

export interface ParsedImageDataUrl {
	mimeType: string
	bytes: Buffer
}

export function imageStoreDirectoryForRunsBase(runsBaseDir: string): string {
	return path.resolve(runsBaseDir, '..', 'images')
}

export function dataUrlLengthWithinLimit(length: number): boolean {
	return Number.isInteger(length) && length >= 0 && length <= MAX_IMAGE_DATA_URL_CHARS
}

export function parseDataUrl(dataUrl: string): ParsedDataUrl {
	if (!dataUrlLengthWithinLimit(dataUrl.length)) throw new Error('image data URL exceeds the provider limit')
	if (!dataUrl.startsWith('data:')) throw new Error('malformed image data URL: missing data: prefix')
	const commaIndex = dataUrl.indexOf(',')
	if (commaIndex === -1) throw new Error('malformed image data URL: missing comma separator')
	const metadata = dataUrl.slice('data:'.length, commaIndex)
	if (!metadata.endsWith(';base64')) throw new Error('malformed image data URL: only base64 payloads are supported')
	const mimeType = metadata.slice(0, -';base64'.length)
	if (mimeType === '') throw new Error('malformed image data URL: missing mime type')
	const base64 = dataUrl.slice(commaIndex + 1)
	if (base64 === '' || base64.length % 4 !== 0 || !BASE64_PATTERN.test(base64)) {
		throw new Error('malformed image data URL: invalid base64 payload')
	}
	return { mimeType, base64 }
}

export function parseImageDataUrl(dataUrl: string): ParsedImageDataUrl {
	const parsed = parseDataUrl(dataUrl)
	if (parsed.base64.length > MAX_IMAGE_ENCODED_BYTES) throw new Error('image payload exceeds the encoded size limit')
	const bytes = Buffer.from(parsed.base64, 'base64')
	if (bytes.length > MAX_IMAGE_DECODED_BYTES) throw new Error('image payload exceeds the decoded size limit')
	return { mimeType: parsed.mimeType, bytes }
}

export function toDataUrl(mimeType: string, bytes: Uint8Array): string {
	const dataUrl = `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`
	if (!dataUrlLengthWithinLimit(dataUrl.length)) throw new Error('image data URL exceeds the provider limit')
	return dataUrl
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
	return (bytes[offset] ?? 0) * 0x100 + (bytes[offset + 1] ?? 0)
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
	return (bytes[offset] ?? 0) + ((bytes[offset + 1] ?? 0) << 8) + ((bytes[offset + 2] ?? 0) << 16)
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
	return (bytes[offset] ?? 0) + ((bytes[offset + 1] ?? 0) << 8)
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
	return ((bytes[offset] ?? 0) * 0x1000000) + (((bytes[offset + 1] ?? 0) << 16) | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0))
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
	return ((bytes[offset] ?? 0)) + ((bytes[offset + 1] ?? 0) << 8) + ((bytes[offset + 2] ?? 0) << 16) + ((bytes[offset + 3] ?? 0) * 0x1000000)
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
	let text = ''
	for (let index = 0; index < length; index++) text += String.fromCharCode(bytes[offset + index] ?? 0)
	return text
}

function checkedDimensions(width: number, height: number): { width: number; height: number } {
	assertDimensionsWithinLimits(width, height)
	return { width, height }
}

function isJpegStartOfFrame(marker: number): boolean {
	return (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)
}

function readPngDimensions(bytes: Uint8Array): { width: number; height: number } {
	if (bytes.length < 24) throw new Error('malformed PNG image: truncated header')
	if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) throw new Error('malformed PNG image: missing signature')
	if (readUint32BE(bytes, 8) !== 13) throw new Error('malformed PNG image: invalid IHDR length')
	if (asciiAt(bytes, 12, 4) !== 'IHDR') throw new Error('malformed PNG image: missing IHDR chunk')
	return checkedDimensions(readUint32BE(bytes, 16), readUint32BE(bytes, 20))
}

function readGifDimensions(bytes: Uint8Array): { width: number; height: number } {
	if (bytes.length < 10) throw new Error('malformed GIF image: truncated header')
	const signature = asciiAt(bytes, 0, 6)
	if (signature !== 'GIF87a' && signature !== 'GIF89a') throw new Error('malformed GIF image: missing GIF87a/GIF89a signature')
	return checkedDimensions(readUint16LE(bytes, 6), readUint16LE(bytes, 8))
}

function readJpegDimensions(bytes: Uint8Array): { width: number; height: number } {
	if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('malformed JPEG image: missing start-of-image marker')
	let offset = 2
	while (offset + 4 <= bytes.length) {
		if (bytes[offset] !== 0xff) {
			offset++
			continue
		}
		const marker = bytes[offset + 1] ?? 0
		if (marker === 0xff) {
			offset++
			continue
		}
		if (marker === 0xd8 || marker === 0xd9) {
			offset += 2
			continue
		}
		if (marker === 0xda) break
		const segmentLength = readUint16BE(bytes, offset + 2)
		if (segmentLength < 2) throw new Error('malformed JPEG image: invalid segment length')
		const segmentEnd = offset + 2 + segmentLength
		if (segmentEnd > bytes.length) throw new Error('malformed JPEG image: segment exceeds image bounds')
		if (isJpegStartOfFrame(marker)) {
			if (segmentLength < 7) throw new Error('malformed JPEG image: truncated start-of-frame segment')
			return checkedDimensions(readUint16BE(bytes, offset + 7), readUint16BE(bytes, offset + 5))
		}
		offset = segmentEnd
	}
	throw new Error('malformed JPEG image: missing start-of-frame segment')
}

function readWebpDimensions(bytes: Uint8Array): { width: number; height: number } {
	if (bytes.length < 20 || asciiAt(bytes, 0, 4) !== 'RIFF' || asciiAt(bytes, 8, 4) !== 'WEBP') throw new Error('malformed WebP image: missing RIFF/WEBP header')
	const riffSize = readUint32LE(bytes, 4)
	if (8 + riffSize > bytes.length) throw new Error('malformed WebP image: RIFF size exceeds image bounds')
	const chunkSize = readUint32LE(bytes, 16)
	if (chunkSize === 0 || 20 + chunkSize > bytes.length) throw new Error('malformed WebP image: chunk exceeds image bounds')
	const chunkType = asciiAt(bytes, 12, 4)
	if (chunkType === 'VP8X') {
		if (chunkSize < 10 || bytes.length < 30) throw new Error('malformed WebP image: truncated VP8X chunk')
		return checkedDimensions(1 + readUint24LE(bytes, 24), 1 + readUint24LE(bytes, 27))
	}
	if (chunkType === 'VP8 ') {
		if (chunkSize < 10 || bytes.length < 30) throw new Error('malformed WebP image: truncated VP8 chunk')
		if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) throw new Error('malformed WebP image: missing VP8 start code')
		return checkedDimensions(readUint16LE(bytes, 26) & 0x3fff, readUint16LE(bytes, 28) & 0x3fff)
	}
	if (chunkType === 'VP8L') {
		if (chunkSize < 5 || bytes.length < 25) throw new Error('malformed WebP image: truncated VP8L chunk')
		if (bytes[20] !== 0x2f) throw new Error('malformed WebP image: missing VP8L signature')
		const second = bytes[22] ?? 0
		const third = bytes[23] ?? 0
		const fourth = bytes[24] ?? 0
		const width = 1 + ((bytes[21] ?? 0) | ((second & 0x3f) << 8))
		const height = 1 + ((second >> 6) | (third << 2) | ((fourth & 0x0f) << 10))
		return checkedDimensions(width, height)
	}
	throw new Error(`malformed WebP image: unsupported chunk ${chunkType}`)
}

export function readImageDimensions(bytes: Uint8Array, mimeType: string): { width: number; height: number } {
	if (mimeType === 'image/png') return readPngDimensions(bytes)
	if (mimeType === 'image/jpeg') return readJpegDimensions(bytes)
	if (mimeType === 'image/webp') return readWebpDimensions(bytes)
	if (mimeType === 'image/gif') return readGifDimensions(bytes)
	throw new Error(`unsupported image mime type: ${mimeType}`)
}

function sha256Hex(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex')
}

export function assertPathWithinDirectory(directory: string, targetPath: string): void {
	const relative = path.relative(directory, targetPath)
	if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('image reference escapes the image store')
}

export function imagePathForReference(directory: string, reference: ImageReference): string {
	if (!isImageReference(reference)) throw new Error('invalid image reference')
	const extension = imageExtensionForMimeType(reference.mimeType)
	const targetPath = path.resolve(directory, `${reference.sha256}.${extension}`)
	assertPathWithinDirectory(directory, targetPath)
	return targetPath
}

export function verifyImageBytes(reference: ImageReference, bytes: Uint8Array): void {
	if (!isImageReference(reference)) throw new Error('invalid image reference')
	if (bytes.length > MAX_IMAGE_DECODED_BYTES) throw new Error(`image ${reference.sha256} exceeds the decoded size limit`)
	if (sha256Hex(bytes) !== reference.sha256) throw new Error(`image ${reference.sha256} failed its content check`)
	const dimensions = readImageDimensions(bytes, reference.mimeType)
	if (dimensions.width !== reference.width || dimensions.height !== reference.height) throw new Error(`image ${reference.sha256} does not match its reference dimensions`)
}

export interface ImageStore {
	put(dataUrl: string, mimeType: string): ImageReference
	read(reference: ImageReference): string
	has(reference: ImageReference): boolean
	verify(reference: ImageReference): void
	validate(reference: ImageReference): void
}

export interface ImageStoreConfig {
	directory: string
}

function resolveStoreDirectory(directory: string, create: boolean): string | undefined {
	if (create) fs.mkdirSync(directory, { recursive: true })
	if (!fs.existsSync(directory)) return undefined
	const realDirectory = fs.realpathSync(directory)
	if (realDirectory !== directory) throw new Error('image store directory is not a real directory')
	return directory
}

export function createImageStore(config: ImageStoreConfig): ImageStore {
	const directory = path.resolve(config.directory)

	function validate(reference: ImageReference): void {
		imagePathForReference(directory, reference)
	}

	function readVerifiedBytes(reference: ImageReference): Buffer {
		validate(reference)
		const safeDirectory = resolveStoreDirectory(directory, false)
		if (safeDirectory === undefined) throw new Error(`image ${reference.sha256} is unavailable`)
		const targetPath = imagePathForReference(safeDirectory, reference)
		if (!fs.existsSync(targetPath)) throw new Error(`image ${reference.sha256} is unavailable`)
		let descriptor: number
		try {
			descriptor = fs.openSync(targetPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
		} catch {
			throw new Error(`image ${reference.sha256} is unavailable`)
		}
		try {
			const stat = fs.fstatSync(descriptor)
			if (!stat.isFile() || stat.size > MAX_IMAGE_DECODED_BYTES) throw new Error(`image ${reference.sha256} is unavailable`)
			const bytes = fs.readFileSync(descriptor)
			verifyImageBytes(reference, bytes)
			return bytes
		} finally {
			fs.closeSync(descriptor)
		}
	}

	return {
		put(dataUrl, mimeType) {
			const parsed = parseImageDataUrl(dataUrl)
			if (parsed.mimeType !== mimeType) throw new Error(`image data URL mime type ${parsed.mimeType} does not match declared mime type ${mimeType}`)
			const dimensions = readImageDimensions(parsed.bytes, mimeType)
			const sha256 = sha256Hex(parsed.bytes)
			const reference: ImageReference = { sha256, mimeType, width: dimensions.width, height: dimensions.height }
			const safeDirectory = resolveStoreDirectory(directory, true)
			if (safeDirectory === undefined) throw new Error('image store directory is unavailable')
			const targetPath = imagePathForReference(safeDirectory, reference)
			const tempPath = `${targetPath}.${randomUUID()}.tmp`
			fs.writeFileSync(tempPath, parsed.bytes)
			fs.renameSync(tempPath, targetPath)
			return reference
		},
		read(reference) {
			const dataUrl = toDataUrl(reference.mimeType, readVerifiedBytes(reference))
			if (!dataUrlLengthWithinLimit(dataUrl.length)) throw new Error('image data URL exceeds the provider limit')
			return dataUrl
		},
		verify(reference) {
			readVerifiedBytes(reference)
		},
		has(reference) {
			validate(reference)
			const safeDirectory = resolveStoreDirectory(directory, false)
			if (safeDirectory === undefined) return false
			const targetPath = imagePathForReference(safeDirectory, reference)
			if (!fs.existsSync(targetPath)) return false
			const stat = fs.lstatSync(targetPath)
			return stat.isFile() && !stat.isSymbolicLink()
		},
		validate,
	}
}
