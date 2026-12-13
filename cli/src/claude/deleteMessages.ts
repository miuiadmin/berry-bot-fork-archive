import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import type { DeleteMessagesRpcErrorCode, DeleteMessagesRpcRequest, DeleteMessagesRpcResponse, NativeDeleteTarget } from '@hapi/protocol/schemas'
import { isExternalUserMessage } from '@/api/apiSession'
import type { RawJSONLines } from '@/claude/types'
import { getProjectPath } from './utils/path'
import { findClaudeSessionFileSync } from './utils/transcriptEntry'

type ParsedLine = {
    lineIndex: number
    raw: string
    entry: Record<string, unknown> | null
    uuid: string | null
    parentUuid: string | null
    logicalParentUuid: string | null
    effectiveParent: string | null
}

type ChainNode = {
    chainIndex: number
    line: ParsedLine
    uuid: string
    type: string
    subtype?: string
    role: 'user_prompt' | 'assistant' | 'tool_result' | 'compact_boundary' | 'other'
    turnIndex: number
    stepIndex?: number
    anthropicMessageId?: string
    text: string
    textDigest?: string
    toolUseIds: string[]
    toolResultIds: string[]
}

export type ClaudeExcisePlanResult =
    | {
        ok: true
        excisedUuids: string[]
        updatedLines: string[]
    }
    | {
        ok: false
        code: DeleteMessagesRpcErrorCode
        error: string
    }

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null
}

function digestText(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex')
}

function extractMessageText(messageContent: unknown): string {
    if (typeof messageContent === 'string') return messageContent
    if (!Array.isArray(messageContent)) return ''
    const parts: string[] = []
    for (const block of messageContent) {
        const rec = asRecord(block)
        if (!rec) continue
        if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.length > 0) {
            parts.push(rec.text)
        }
    }
    return parts.join('')
}

function extractToolIds(messageContent: unknown): { toolUseIds: string[]; toolResultIds: string[] } {
    const toolUseIds: string[] = []
    const toolResultIds: string[] = []
    if (!Array.isArray(messageContent)) return { toolUseIds, toolResultIds }
    for (const block of messageContent) {
        const rec = asRecord(block)
        if (!rec) continue
        if (rec.type === 'tool_use' && typeof rec.id === 'string' && rec.id.length > 0) {
            toolUseIds.push(rec.id)
        } else if (rec.type === 'tool_result' && typeof rec.tool_use_id === 'string' && rec.tool_use_id.length > 0) {
            toolResultIds.push(rec.tool_use_id)
        }
    }
    return { toolUseIds, toolResultIds }
}

function parseJsonlLines(content: string): {
    lines: ParsedLine[]
    byUuid: Map<string, ParsedLine>
    tailUuid: string | null
} {
    const rawLines = content.split('\n')
    const lines: ParsedLine[] = []
    const byUuid = new Map<string, ParsedLine>()
    let tailUuid: string | null = null

    for (let i = 0; i < rawLines.length; i += 1) {
        const raw = rawLines[i]!
        if (!raw.trim()) continue
        let entry: Record<string, unknown> | null = null
        try {
            const parsed = JSON.parse(raw)
            entry = asRecord(parsed)
        } catch {
            entry = null
        }
        const uuid = entry && typeof entry.uuid === 'string' ? entry.uuid : null
        const parentUuid = entry && typeof entry.parentUuid === 'string' ? entry.parentUuid : null
        const logicalParentUuid = entry && typeof entry.logicalParentUuid === 'string' ? entry.logicalParentUuid : null
        const effectiveParent = parentUuid ?? logicalParentUuid
        const parsedLine: ParsedLine = {
            lineIndex: i,
            raw,
            entry,
            uuid,
            parentUuid,
            logicalParentUuid,
            effectiveParent
        }
        lines.push(parsedLine)

        if (entry && entry.isSidechain !== true && uuid) {
            byUuid.set(uuid, parsedLine)
            if (entry.type === 'user' || entry.type === 'assistant' || entry.type === 'system') {
                tailUuid = uuid
            }
        }
    }

    return { lines, byUuid, tailUuid }
}

function buildActiveChain(byUuid: Map<string, ParsedLine>, tailUuid: string): ChainNode[] {
    const walked: ParsedLine[] = []
    const visited = new Set<string>()
    let cursor: string | null = tailUuid
    while (cursor && !visited.has(cursor)) {
        visited.add(cursor)
        const node = byUuid.get(cursor)
        if (!node) break
        walked.push(node)
        cursor = node.effectiveParent
    }
    walked.reverse()

    const chain: ChainNode[] = []
    let currentTurnIndex = -1
    let userTurnCount = 0
    let stepIndexInTurn = -1
    let currentAnthropicId: string | undefined

    for (let idx = 0; idx < walked.length; idx += 1) {
        const line = walked[idx]!
        const entry = line.entry!
        const uuid = line.uuid!
        const type = typeof entry.type === 'string' ? entry.type : ''
        const subtype = typeof entry.subtype === 'string' ? entry.subtype : undefined
        const msg = asRecord(entry.message)
        const msgContent = msg?.content
        const { toolUseIds, toolResultIds } = extractToolIds(msgContent)
        const text = extractMessageText(msgContent)

        if (type === 'system' && subtype === 'compact_boundary') {
            chain.push({
                chainIndex: idx,
                line,
                uuid,
                type,
                subtype,
                role: 'compact_boundary',
                turnIndex: Math.max(currentTurnIndex, 0),
                text: '',
                toolUseIds: [],
                toolResultIds: []
            })
            continue
        }

        if (type === 'user') {
            if (toolResultIds.length > 0 || entry.toolUseResult !== undefined) {
                chain.push({
                    chainIndex: idx,
                    line,
                    uuid,
                    type,
                    role: 'tool_result',
                    turnIndex: Math.max(currentTurnIndex, 0),
                    stepIndex: Math.max(stepIndexInTurn, 0),
                    text,
                    toolUseIds: [],
                    toolResultIds
                })
                continue
            }
            if (isExternalUserMessage(entry as unknown as RawJSONLines)) {
                currentTurnIndex = userTurnCount
                userTurnCount += 1
                stepIndexInTurn = -1
                currentAnthropicId = undefined
                chain.push({
                    chainIndex: idx,
                    line,
                    uuid,
                    type,
                    role: 'user_prompt',
                    turnIndex: currentTurnIndex,
                    text,
                    ...(text.length > 0 ? { textDigest: digestText(text) } : {}),
                    toolUseIds: [],
                    toolResultIds: []
                })
                continue
            }
            chain.push({
                chainIndex: idx,
                line,
                uuid,
                type,
                role: 'other',
                turnIndex: Math.max(currentTurnIndex, 0),
                text,
                toolUseIds: [],
                toolResultIds: []
            })
            continue
        }

        if (type === 'assistant') {
            const anthropicMessageId = msg && typeof msg.id === 'string' && msg.id.length > 0 ? msg.id : undefined
            if (!anthropicMessageId || anthropicMessageId !== currentAnthropicId) {
                stepIndexInTurn += 1
                currentAnthropicId = anthropicMessageId
            }
            chain.push({
                chainIndex: idx,
                line,
                uuid,
                type,
                role: 'assistant',
                turnIndex: Math.max(currentTurnIndex, 0),
                stepIndex: stepIndexInTurn,
                anthropicMessageId,
                text,
                ...(text.length > 0 ? { textDigest: digestText(text) } : {}),
                toolUseIds,
                toolResultIds: []
            })
            continue
        }

        chain.push({
            chainIndex: idx,
            line,
            uuid,
            type,
            subtype,
            role: 'other',
            turnIndex: Math.max(currentTurnIndex, 0),
            text: '',
            toolUseIds: [],
            toolResultIds: []
        })
    }

    return chain
}

function matchTargetOnChain(
    chain: readonly ChainNode[],
    target: NativeDeleteTarget
): { nodes: ChainNode[] } | { error: string; code: DeleteMessagesRpcErrorCode } {
    // 1. Direct native UUID match.
    if (target.nativeUuid) {
        const direct = chain.find((n) => n.uuid === target.nativeUuid)
        if (direct) return { nodes: [direct] }
    }

    // 2. Direct Anthropic message.id match (groups all chunks of that assistant message).
    if (target.anthropicMessageId) {
        const byMsgId = chain.filter((n) => n.role === 'assistant' && n.anthropicMessageId === target.anthropicMessageId)
        if (byMsgId.length > 0) return { nodes: byMsgId }
    }

    // 3. Tool call ID match.
    if (target.toolCallIds && target.toolCallIds.length > 0) {
        const want = new Set(target.toolCallIds)
        const byTool = chain.filter((n) =>
            target.role === 'tool'
                ? n.role === 'tool_result' && n.toolResultIds.some((id) => want.has(id))
                : n.role === 'assistant' && n.toolUseIds.some((id) => want.has(id))
        )
        if (byTool.length > 0) return { nodes: byTool }
    }

    // 4. Turn index + role + textDigest / stepIndex match.
    const roleNodes = chain.filter((n) =>
        target.role === 'user'
            ? n.role === 'user_prompt'
            : target.role === 'assistant'
                ? n.role === 'assistant'
                : n.role === 'tool_result'
    )

    const inTurn = roleNodes.filter((n) => n.turnIndex === target.turnIndex)
    if (inTurn.length > 0) {
        if (target.textDigest) {
            const byDigest = inTurn.filter((n) => n.textDigest === target.textDigest)
            if (byDigest.length > 0) return { nodes: byDigest }
        }
        if (target.stepIndex !== undefined) {
            const byStep = inTurn.filter((n) => n.stepIndex === target.stepIndex)
            if (byStep.length > 0) return { nodes: byStep }
        }
        if (inTurn.length === 1) {
            return { nodes: inTurn }
        }
        // Multiple chunks of the same assistant message in one turn
        const distinctIds = new Set(inTurn.map((n) => n.anthropicMessageId).filter(Boolean))
        if (distinctIds.size === 1) {
            return { nodes: inTurn }
        }
    }

    // 5. Unique textDigest fallback across active chain.
    if (target.textDigest) {
        const byDigest = roleNodes.filter((n) => n.textDigest === target.textDigest)
        if (byDigest.length === 1) return { nodes: byDigest }
        if (byDigest.length > 1) {
            return { code: 'ambiguous_match', error: `Ambiguous Claude transcript match for message ${target.messageId}` }
        }
    }

    return { code: 'not_found', error: `Claude transcript entry not found for message ${target.messageId}` }
}

/**
 * Pure planner: computes excised UUIDs and produces the exact re-linked JSONL lines
 * (dropping excised entries and updating surviving `parentUuid` / `logicalParentUuid`
 * pointers across every excised span). Mutates nothing on disk.
 */
export function planClaudeJsonlExcision(
    jsonlContent: string,
    request: DeleteMessagesRpcRequest
): ClaudeExcisePlanResult {
    const { lines, byUuid, tailUuid } = parseJsonlLines(jsonlContent)
    if (!tailUuid) {
        return { ok: false, code: 'not_found', error: 'Claude session transcript has no active message chain' }
    }

    const chain = buildActiveChain(byUuid, tailUuid)
    if (chain.length === 0) {
        return { ok: false, code: 'not_found', error: 'Claude session active chain is empty' }
    }

    // Find the last compact_boundary on the active chain: deleting anything at or
    // before it would corrupt compacted lineage and must be refused.
    let lastCompactIdx = -1
    for (let i = 0; i < chain.length; i += 1) {
        if (chain[i]!.role === 'compact_boundary') {
            lastCompactIdx = i
        }
    }

    const selectedChainIndices = new Set<number>()
    for (const target of request.targets) {
        const matched = matchTargetOnChain(chain, target)
        if ('error' in matched) {
            return { ok: false, code: matched.code, error: matched.error }
        }
        for (const node of matched.nodes) {
            if (node.chainIndex <= lastCompactIdx) {
                return {
                    ok: false,
                    code: 'pre_compaction',
                    error: 'Cannot delete messages at or before a compact_boundary'
                }
            }
            selectedChainIndices.add(node.chainIndex)
        }
    }

    if (selectedChainIndices.size === 0) {
        return { ok: false, code: 'not_found', error: 'No Claude transcript entries matched deletion targets' }
    }

    // Transitively close:
    // 1. All assistant entries sharing the same Anthropic message.id.
    // 2. All tool_use <-> tool_result pairs on the active chain.
    const queue = [...selectedChainIndices]
    while (queue.length > 0) {
        const idx = queue.shift()!
        const node = chain[idx]!

        if (node.role === 'assistant' && node.anthropicMessageId) {
            for (const peer of chain) {
                if (!selectedChainIndices.has(peer.chainIndex)
                    && peer.role === 'assistant'
                    && peer.anthropicMessageId === node.anthropicMessageId) {
                    if (peer.chainIndex <= lastCompactIdx) {
                        return {
                            ok: false,
                            code: 'pre_compaction',
                            error: 'Paired assistant entry lies before a compact_boundary'
                        }
                    }
                    selectedChainIndices.add(peer.chainIndex)
                    queue.push(peer.chainIndex)
                }
            }
        }

        if (node.toolUseIds.length > 0) {
            const callSet = new Set(node.toolUseIds)
            for (const peer of chain) {
                if (!selectedChainIndices.has(peer.chainIndex)
                    && peer.role === 'tool_result'
                    && peer.toolResultIds.some((id) => callSet.has(id))) {
                    if (peer.chainIndex <= lastCompactIdx) {
                        return {
                            ok: false,
                            code: 'pre_compaction',
                            error: 'Paired tool_result lies before a compact_boundary'
                        }
                    }
                    selectedChainIndices.add(peer.chainIndex)
                    queue.push(peer.chainIndex)
                }
            }
        }

        if (node.toolResultIds.length > 0) {
            const callSet = new Set(node.toolResultIds)
            for (const peer of chain) {
                if (!selectedChainIndices.has(peer.chainIndex)
                    && peer.role === 'assistant'
                    && peer.toolUseIds.some((id) => callSet.has(id))) {
                    if (peer.chainIndex <= lastCompactIdx) {
                        return {
                            ok: false,
                            code: 'pre_compaction',
                            error: 'Paired tool_use assistant entry lies before a compact_boundary'
                        }
                    }
                    selectedChainIndices.add(peer.chainIndex)
                    queue.push(peer.chainIndex)
                }
            }
        }
    }

    // Validate surviving post-compaction message chain:
    // - No leading assistant message.
    // - No two distinct assistant message groups adjacent without an intervening user/tool_result entry.
    const survivingPostCompact = chain.filter((n) =>
        n.chainIndex > lastCompactIdx
        && !selectedChainIndices.has(n.chainIndex)
        && (n.role === 'user_prompt' || n.role === 'assistant' || n.role === 'tool_result')
    )
    if (survivingPostCompact.length > 0 && survivingPostCompact[0]!.role === 'assistant') {
        return {
            ok: false,
            code: 'role_alternation_invalid',
            error: 'Deleting selected message(s) would leave a leading assistant message'
        }
    }
    for (let i = 1; i < survivingPostCompact.length; i += 1) {
        const prev = survivingPostCompact[i - 1]!
        const curr = survivingPostCompact[i]!
        if (prev.role === 'assistant' && curr.role === 'assistant') {
            const sameMessageGroup = prev.anthropicMessageId !== undefined
                && curr.anthropicMessageId !== undefined
                && prev.anthropicMessageId === curr.anthropicMessageId
            if (!sameMessageGroup) {
                return {
                    ok: false,
                    code: 'role_alternation_invalid',
                    error: 'Deleting selected message(s) would leave two adjacent assistant responses'
                }
            }
        }
    }

    const excisedUuids = [...selectedChainIndices]
        .sort((a, b) => a - b)
        .map((idx) => chain[idx]!.uuid)
    const excisedSet = new Set(excisedUuids)

    const resolveSurvivingParent = (startParent: string | null): string | null => {
        const seen = new Set<string>()
        let cursor = startParent
        while (cursor && excisedSet.has(cursor) && !seen.has(cursor)) {
            seen.add(cursor)
            const node = byUuid.get(cursor)
            cursor = node ? node.effectiveParent : null
        }
        return cursor
    }

    const updatedLines: string[] = []
    for (const line of lines) {
        if (line.uuid && excisedSet.has(line.uuid)) {
            // Drop excised entry from JSONL.
            continue
        }
        if (line.entry) {
            let mutated = false
            const copy = { ...line.entry }
            if (typeof copy.parentUuid === 'string' && excisedSet.has(copy.parentUuid)) {
                copy.parentUuid = resolveSurvivingParent(copy.parentUuid)
                mutated = true
            }
            if (typeof copy.logicalParentUuid === 'string' && excisedSet.has(copy.logicalParentUuid)) {
                copy.logicalParentUuid = resolveSurvivingParent(copy.logicalParentUuid)
                mutated = true
            }
            updatedLines.push(mutated ? JSON.stringify(copy) : line.raw)
        } else {
            updatedLines.push(line.raw)
        }
    }

    return { ok: true, excisedUuids, updatedLines }
}

/**
 * Atomically rewrite a Claude Code JSONL transcript file to excise `request.targets`,
 * re-linking surviving `parentUuid` / `logicalParentUuid` pointers via temp file + fsync + rename.
 */
export async function deleteClaudeMessagesOnDisk(params: {
    workingDirectory: string
    sessionId: string
    request: DeleteMessagesRpcRequest
    strategy?: 'restarted' | 'on-disk'
}): Promise<DeleteMessagesRpcResponse> {
    const file = findClaudeSessionFileSync(params.sessionId, {
        projectDir: getProjectPath(params.workingDirectory)
    })
    if (!existsSync(file)) {
        return { ok: false, code: 'not_found', error: `Claude transcript not found for session ${params.sessionId}` }
    }

    let originalContent: string
    let fileMode = 0o600
    try {
        originalContent = readFileSync(file, 'utf-8')
        fileMode = statSync(file).mode & 0o777
    } catch (error) {
        return {
            ok: false,
            code: 'failed',
            error: `Failed to read Claude transcript: ${error instanceof Error ? error.message : String(error)}`
        }
    }

    const plan = planClaudeJsonlExcision(originalContent, params.request)
    if (!plan.ok) {
        return plan
    }

    const nextContent = plan.updatedLines.length > 0
        ? plan.updatedLines.join('\n') + '\n'
        : ''
    const tmpPath = `${file}.delete.${randomUUID()}.tmp`

    try {
        const handle = await open(tmpPath, 'wx', fileMode || 0o600)
        try {
            await handle.writeFile(nextContent, 'utf-8')
            await handle.sync()
        } finally {
            await handle.close()
        }
        await rename(tmpPath, file)
        return { ok: true, nativeStrategy: params.strategy ?? 'on-disk' }
    } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => undefined)
        return {
            ok: false,
            code: 'failed',
            error: `Failed to atomically rewrite Claude transcript: ${error instanceof Error ? error.message : String(error)}`
        }
    }
}
