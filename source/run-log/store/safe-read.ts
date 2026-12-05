import * as fs from 'node:fs'

export type SafeFileRead = { ok: true; text: string } | { ok: false; reason: 'missing' | 'unreadable' | 'not-regular' | 'too-large' }
export type SafeTailRead = { ok: true; text: string; fromStart: boolean } | { ok: false; reason: 'missing' | 'unreadable' | 'not-regular' }

interface OpenedRegularFile {
	descriptor: number
	size: number
}

function openRegularFile(filePath: string): OpenedRegularFile | null {
	let descriptor: number
	try {
		descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
	} catch {
		return null
	}
	try {
		const stat = fs.fstatSync(descriptor)
		if (!stat.isFile()) {
			fs.closeSync(descriptor)
			return null
		}
		return { descriptor, size: stat.size }
	} catch {
		fs.closeSync(descriptor)
		return null
	}
}

function readRange(descriptor: number, start: number, length: number): string | null {
	const buffer = Buffer.alloc(length)
	let totalRead = 0
	while (totalRead < length) {
		const bytesRead = fs.readSync(descriptor, buffer, totalRead, length - totalRead, start + totalRead)
		if (bytesRead === 0) break
		totalRead += bytesRead
	}
	if (totalRead !== length) return null
	return buffer.toString('utf8')
}

export function readFileSafely(filePath: string, maxBytes: number): SafeFileRead {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error(`safe read: invalid byte cap ${maxBytes}`)
	if (!fs.existsSync(filePath)) return { ok: false, reason: 'missing' }
	const opened = openRegularFile(filePath)
	if (opened === null) return { ok: false, reason: 'not-regular' }
	try {
		if (opened.size > maxBytes) return { ok: false, reason: 'too-large' }
		const text = readRange(opened.descriptor, 0, opened.size)
		return text === null ? { ok: false, reason: 'unreadable' } : { ok: true, text }
	} finally {
		fs.closeSync(opened.descriptor)
	}
}

export function readFileTailSafely(filePath: string, maxBytes: number): SafeTailRead {
	if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error(`safe read: invalid tail cap ${maxBytes}`)
	if (!fs.existsSync(filePath)) return { ok: false, reason: 'missing' }
	const opened = openRegularFile(filePath)
	if (opened === null) return { ok: false, reason: 'not-regular' }
	try {
		const start = Math.max(0, opened.size - maxBytes)
		const text = readRange(opened.descriptor, start, opened.size - start)
		return text === null ? { ok: false, reason: 'unreadable' } : { ok: true, text, fromStart: start === 0 }
	} finally {
		fs.closeSync(opened.descriptor)
	}
}

export function safeFileSize(filePath: string): number | null {
	if (!fs.existsSync(filePath)) return null
	const opened = openRegularFile(filePath)
	if (opened === null) return null
	fs.closeSync(opened.descriptor)
	return opened.size
}
