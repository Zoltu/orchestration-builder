import type { CapturedImage, ImageAttachment, LoggedImageReference, Message, ToolCall } from './types.js'
import { isImageDetail, isImageReference, MAX_IMAGES_PER_MESSAGE } from './images/image-reference.js'
import { isObject, isString } from './validation.js'

export { isImageDetail, isImageReference }

const messageRoles: readonly Message['role'][] = ['system', 'user', 'assistant', 'tool']
const ATTACHMENT_KEYS: ReadonlySet<string> = new Set(['reference', 'detail'])
const CAPTURED_IMAGE_KEYS: ReadonlySet<string> = new Set(['reference', 'dataUrl', 'detail'])
const LOGGED_REFERENCE_KEYS: ReadonlySet<string> = new Set(['reference', 'detail'])

function hasOnlyKeys(value: Record<string, unknown>, allowedKeys: ReadonlySet<string>): boolean {
	for (const key of Object.keys(value)) {
		if (!allowedKeys.has(key)) return false
	}
	return true
}

export function isImageAttachment(value: unknown): value is ImageAttachment {
	if (!isObject(value)) return false
	if (!hasOnlyKeys(value, ATTACHMENT_KEYS)) return false
	if (!isImageReference(value.reference)) return false
	if (value.detail !== undefined && !isImageDetail(value.detail)) return false
	return true
}

export function isCapturedImage(value: unknown): value is CapturedImage {
	if (!isObject(value)) return false
	if (!hasOnlyKeys(value, CAPTURED_IMAGE_KEYS)) return false
	if (!isImageReference(value.reference)) return false
	if (!isString(value.dataUrl) || value.dataUrl === '') return false
	if (value.detail !== undefined && !isImageDetail(value.detail)) return false
	return true
}

export function isToolCall(value: unknown): value is ToolCall {
	if (!isObject(value)) return false
	if (!isString(value.id)) return false
	if (value.type !== 'function') return false
	if (!isObject(value.function)) return false
	if (!isString(value.function.name)) return false
	if (!isString(value.function.arguments)) return false
	return true
}

export function isMessage(value: unknown): value is Message {
	if (!isObject(value)) return false
	if (!isString(value.role) || !messageRoles.some((role) => role === value.role)) return false
	if (!isString(value.content)) return false
	if (value.reasoning !== undefined && value.reasoning !== null && !isString(value.reasoning)) return false
	if (value.tool_call_id !== undefined && !isString(value.tool_call_id)) return false
	if (value.tool_calls !== undefined && (!Array.isArray(value.tool_calls) || !value.tool_calls.every(isToolCall))) return false
	if (value.images !== undefined) {
		if (!Array.isArray(value.images) || value.images.length > MAX_IMAGES_PER_MESSAGE) return false
		if (!value.images.every(isImageAttachment)) return false
	}
	return true
}

export function isLoggedImageReference(value: unknown): value is LoggedImageReference {
	if (!isObject(value)) return false
	if (!hasOnlyKeys(value, LOGGED_REFERENCE_KEYS)) return false
	if (!isImageReference(value.reference)) return false
	if (value.detail !== undefined && !isImageDetail(value.detail)) return false
	return true
}
