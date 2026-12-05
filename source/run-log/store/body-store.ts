import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { safeJsonParse } from '../../executor/validation.js'
import { ensureRunSubdirectory, resolveExistingRunSubdirectory } from './directory.js'
import type { PutBody, ReadBody } from './event-bodies.js'
import { readFileSafely, safeFileSize } from './safe-read.js'

export const BODIES_DIR_NAME = 'bodies'
export const BODY_REF_PREFIX = 'sha256:'
export const BODY_MAX_BYTES = 64 * 1024 * 1024

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/

export type ParsedBodyRef = { ok: true; hex: string } | { ok: false }

export function sha256HexOfText(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function formatBodyRef(hex: string): string {
	if (!SHA256_HEX_PATTERN.test(hex)) throw new Error(`invalid sha256 hex: ${hex}`)
	return `${BODY_REF_PREFIX}${hex}`
}

export function parseBodyRef(ref: string): ParsedBodyRef {
	if (!ref.startsWith(BODY_REF_PREFIX)) return { ok: false }
	const hex = ref.slice(BODY_REF_PREFIX.length)
	if (!SHA256_HEX_PATTERN.test(hex)) return { ok: false }
	return { ok: true, hex }
}

export function isBodyRef(value: unknown): value is string {
	return typeof value === 'string' && parseBodyRef(value).ok
}

export function bodyTextWithinSizeCap(text: string, maxBytes: number = BODY_MAX_BYTES): boolean {
	return Buffer.byteLength(text, 'utf8') <= maxBytes
}

export function bodyTextIsValid(text: string, hex: string): boolean {
	if (sha256HexOfText(text) !== hex) return false
	return safeJsonParse(text).ok
}

function readBodyText(targetPath: string, ref: string): string {
	const result = readFileSafely(targetPath, BODY_MAX_BYTES)
	if (!result.ok) {
		if (result.reason === 'too-large') throw new Error(`run body store: body ${ref} exceeds the size cap`)
		if (result.reason === 'not-regular') throw new Error(`run body store: body ${ref} is not a regular file`)
		throw new Error(`run body store: body ${ref} is missing or unreadable`)
	}
	return result.text
}

function readBodyTextIfValid(targetPath: string, hex: string): string | null {
	try {
		const text = readBodyText(targetPath, formatBodyRef(hex))
		return bodyTextIsValid(text, hex) ? text : null
	} catch {
		return null
	}
}

function writeBodyAtomically(bodiesDir: string, targetPath: string, contents: string): void {
	const tempPath = path.join(bodiesDir, `${randomUUID()}.tmp`)
	try {
		fs.writeFileSync(tempPath, contents, { flag: 'wx' })
		fs.renameSync(tempPath, targetPath)
	} catch (error) {
		if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath)
		throw error
	}
}

export interface BodyReadWithSize {
	value: unknown
	bytes: number
}

export interface RunBodyStore {
	put: PutBody
	read: ReadBody
	readWithSize: (ref: string) => BodyReadWithSize
	size: (ref: string) => number | null
	has: (ref: string) => boolean
	verify: (ref: string) => boolean
}

export function createRunBodyStore(runDir: string): RunBodyStore {
	let writableBodiesDir: string | undefined

	function bodiesDirForWrite(): string {
		writableBodiesDir ??= ensureRunSubdirectory(runDir, BODIES_DIR_NAME)
		return writableBodiesDir
	}

	function bodyPathForRead(ref: string): string | null {
		const parsed = parseBodyRef(ref)
		if (!parsed.ok) return null
		const bodiesDir = resolveExistingRunSubdirectory(runDir, BODIES_DIR_NAME)
		return bodiesDir === null ? null : path.join(bodiesDir, parsed.hex)
	}

	function put(value: unknown): string | null {
		const text = JSON.stringify(value)
		if (text === undefined) throw new Error('run body store: value is not JSON-serializable')
		if (!bodyTextWithinSizeCap(text)) return null
		const hex = sha256HexOfText(text)
		const ref = formatBodyRef(hex)
		const bodiesDir = bodiesDirForWrite()
		const targetPath = path.join(bodiesDir, hex)
		const existingText = readBodyTextIfValid(targetPath, hex)
		if (existingText !== null) return ref
		writeBodyAtomically(bodiesDir, targetPath, text)
		return ref
	}

	function readWithSize(ref: string): BodyReadWithSize {
		const parsed = parseBodyRef(ref)
		if (!parsed.ok) throw new Error(`run body store: invalid body ref "${ref}"`)
		const targetPath = bodyPathForRead(ref)
		if (targetPath === null) throw new Error(`run body store: missing body ${ref}`)
		const text = readBodyText(targetPath, ref)
		if (!bodyTextIsValid(text, parsed.hex)) throw new Error(`run body store: corrupt body ${ref}`)
		const parsedBody = safeJsonParse(text)
		if (!parsedBody.ok) throw new Error(`run body store: corrupt body ${ref}`)
		return { value: parsedBody.value, bytes: Buffer.byteLength(text, 'utf8') }
	}

	function read(ref: string): unknown {
		return readWithSize(ref).value
	}

	function size(ref: string): number | null {
		const targetPath = bodyPathForRead(ref)
		return targetPath === null ? null : safeFileSize(targetPath)
	}

	function has(ref: string): boolean {
		const targetPath = bodyPathForRead(ref)
		if (targetPath === null) return false
		const result = readFileSafely(targetPath, BODY_MAX_BYTES)
		return result.ok
	}

	function verify(ref: string): boolean {
		const parsed = parseBodyRef(ref)
		if (!parsed.ok) return false
		const targetPath = bodyPathForRead(ref)
		if (targetPath === null) return false
		const text = readBodyTextIfValid(targetPath, parsed.hex)
		return text !== null
	}

	return { put, read, readWithSize, size, has, verify }
}
