import * as fs from 'node:fs'
import * as path from 'node:path'
import type { LogEvent } from '../../executor/types.js'
import { isObject } from '../../executor/validation.js'
import { ensureRunSubdirectory, resolveExistingRunSubdirectory } from './directory.js'
import { readFileSafely } from './safe-read.js'

export const AGENTS_DIR_NAME = 'agents'
export const ROLE_INDEX_FILE_NAME = 'index.jsonl'
export const AGENT_FILE_MAX_BYTES = 64 * 1024 * 1024
export const AGENT_INDEX_MAX_BYTES = 16 * 1024 * 1024
const ROLE_ID_PATTERN = /^[A-Za-z0-9._-]+$/
const ROLE_CALL_PREFIX = 'role:'

export type AgentEventAppender = (event: LogEvent) => void
export type RoleIndexAppender = (event: LogEvent) => void

export function isSafeAgentRoleId(value: unknown): value is string {
	if (typeof value !== 'string') return false
	if (value === '.' || value === '..') return false
	return ROLE_ID_PATTERN.test(value)
}

export function agentFileRoleIdOf(event: LogEvent): string | null {
	if (!isObject(event.payload)) return null
	const roleId = event.payload['roleId']
	if (roleId !== undefined) return isSafeAgentRoleId(roleId) ? roleId : null
	const parentCallId = event.payload['parentCallId']
	if (typeof parentCallId !== 'string') return null
	if (!parentCallId.startsWith(ROLE_CALL_PREFIX)) return null
	const candidate = parentCallId.slice(ROLE_CALL_PREFIX.length)
	return isSafeAgentRoleId(candidate) ? candidate : null
}

export function ensureAgentsDirectory(runDir: string): string {
	return ensureRunSubdirectory(runDir, AGENTS_DIR_NAME)
}

export function agentFilePath(runDir: string, roleId: string): string {
	if (!isSafeAgentRoleId(roleId)) throw new Error(`run log: role id "${roleId}" is not a safe agent file name`)
	return path.resolve(runDir, AGENTS_DIR_NAME, `${roleId}.jsonl`)
}

function appendAgentLine(targetPath: string, event: LogEvent): void {
	if (fs.existsSync(targetPath)) {
		const stat = fs.lstatSync(targetPath)
		if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('run log: agent projection must be a regular file')
	}
	let descriptor: number
	try {
		descriptor = fs.openSync(targetPath, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o666)
	} catch {
		throw new Error('run log: agent projection must be a regular file')
	}
	try {
		const stat = fs.fstatSync(descriptor)
		if (!stat.isFile()) throw new Error('run log: agent projection must be a regular file')
		fs.writeSync(descriptor, JSON.stringify(event) + '\n')
	} finally {
		fs.closeSync(descriptor)
	}
}

export function isRoleIndexEvent(event: LogEvent): boolean {
	return event.type === 'role_start' || event.type === 'role_finished'
}

export function createAgentEventAppender(runDir: string): AgentEventAppender {
	const agentsDir = ensureAgentsDirectory(runDir)
	return (event) => {
		const roleId = agentFileRoleIdOf(event)
		if (roleId === null) return
		appendAgentLine(path.join(agentsDir, `${roleId}.jsonl`), event)
	}
}

export function createRoleIndexAppender(runDir: string): RoleIndexAppender {
	const agentsDir = ensureAgentsDirectory(runDir)
	return (event) => {
		if (!isRoleIndexEvent(event)) return
		appendAgentLine(path.join(agentsDir, ROLE_INDEX_FILE_NAME), event)
	}
}

export function readRoleIndexText(runDir: string): string | null {
	const agentsDir = resolveExistingRunSubdirectory(runDir, AGENTS_DIR_NAME)
	if (agentsDir === null) return null
	const result = readFileSafely(path.join(agentsDir, ROLE_INDEX_FILE_NAME), AGENT_INDEX_MAX_BYTES)
	return result.ok ? result.text : null
}

function existingOrCreatedAgentsDirectory(runDir: string): string {
	const agentsDir = path.resolve(runDir, AGENTS_DIR_NAME)
	if (!fs.existsSync(agentsDir)) return ensureAgentsDirectory(runDir)
	const stat = fs.lstatSync(agentsDir)
	if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('run log: agents must be a real directory')
	const resolvedRunDir = fs.realpathSync(runDir)
	const resolvedAgentsDir = fs.realpathSync(agentsDir)
	if (resolvedAgentsDir !== path.join(resolvedRunDir, AGENTS_DIR_NAME)) throw new Error('run log: agents resolves outside the run directory')
	return resolvedAgentsDir
}

export function appendAgentEvent(runDir: string, event: LogEvent): void {
	const roleId = agentFileRoleIdOf(event)
	if (roleId === null) return
	const agentsDir = existingOrCreatedAgentsDirectory(runDir)
	appendAgentLine(path.join(agentsDir, `${roleId}.jsonl`), event)
}

export function readAgentFileText(runDir: string, roleId: string): string | null {
	if (!isSafeAgentRoleId(roleId)) return null
	const agentsDir = resolveExistingRunSubdirectory(runDir, AGENTS_DIR_NAME)
	if (agentsDir === null) return null
	const result = readFileSafely(path.join(agentsDir, `${roleId}.jsonl`), AGENT_FILE_MAX_BYTES)
	return result.ok ? result.text : null
}
