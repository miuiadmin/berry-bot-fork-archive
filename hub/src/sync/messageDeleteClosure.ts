import { createHash } from 'node:crypto'
import { AGENT_MESSAGE_PAYLOAD_TYPE, isObject } from '@hapi/protocol'
import { unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol/messages'
import type { DeleteMessageResponse, Metadata, NativeDeleteTarget } from '@hapi/protocol/schemas'
import type { StoredMessage } from '../store/types'

export type DeleteExpandedReason = NonNullable<DeleteMessageResponse['expandedReason']>

export type ClassifiedKind = 'user' | 'assistant' | 'tool_result' | 'event'

type ClassifiedRow = {
    message: StoredMessage
    index: number
    kind: ClassifiedKind
    /** 0-based user turn index among invoked user turns (or 0 if before first user). */
    turnIndex: number
    /** 0-based assistant step index within the turn (for assistant/tool_result rows). */
    stepIndex?: number
    /** Explicit step group id within the turn (for assistant rows sharing a step). */
    stepGroupKey?: string
    /** Claude entry uuid if present in content or metadata. */
    nativeUuid?: string
    /** Anthropic message.id for Claude assistant rows. */
    anthropicMessageId?: string
    /** Explicit DSH native seq if imported with `dsh:<nativeId>:<seq>` localId. */
    nativeSeq?: number
    /** Sub-kind for DSH/agent rows ('message' | 'reasoning' | 'tool-call' | 'tool-call-result' | 'error'). */
    agentDataType?: string
    /** Stream/message id for DSH agent rows. */
    agentMessageId?: string
    /** Extracted text content (user prompt or assistant text). */
    text?: string
    /** SHA-256 digest of text content. */
    textDigest?: string
    /** Tool call IDs carried by this row (tool-call / tool_use / tool-call-result / tool_result). */
    toolCallIds: string[]
}

export type MessageDeletionClosureResult =
    | {
        ok: true
        deletedMessages: StoredMessage[]
        deletedMessageIds: string[]
        expandedReason?: DeleteExpandedReason
        nativeTargets: NativeDeleteTarget[]
        totalUserTurns: number
    }
    | {
        ok: false
        code: 'not_found' | 'queued_message' | 'invalid_request'
        error: string
    }

export function digestMessageText(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex')
}

function positionAt(message: StoredMessage): number {
    return message.invokedAt ?? message.createdAt
}

function byDisplayPosition(a: StoredMessage, b: StoredMessage): number {
    const byTime = positionAt(a) - positionAt(b)
    return byTime !== 0 ? byTime : a.seq - b.seq
}

function parseDshImportedSeq(localId: string | null): number | undefined {
    if (!localId || !localId.startsWith('dsh:')) return undefined
    const parts = localId.split(':')
    // Format: dsh:<nativeId>:<seq> or dsh:<nativeId>:<seq>:<blockIndex>
    if (parts.length < 3) return undefined
    const seqStr = parts[2]
    if (!seqStr || !/^\d+$/.test(seqStr)) return undefined
    const seq = Number(seqStr)
    return Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined
}

function extractTextFromBlocks(blocks: unknown): string {
    if (!Array.isArray(blocks)) return ''
    const parts: string[] = []
    for (const block of blocks) {
        if (!isObject(block)) continue
        if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
            parts.push(block.text)
        }
    }
    return parts.join('')
}

function classifyStoredMessage(
    message: StoredMessage,
    metadata: Metadata | null | undefined
): Omit<ClassifiedRow, 'index' | 'turnIndex' | 'stepIndex' | 'stepGroupKey'> {
    const nativeSeq = parseDshImportedSeq(message.localId)
    const entryUuidFromMeta = message.localId
        ? metadata?.conversationHistoryEntryIds?.[message.localId]
        : undefined
    const envelope = unwrapRoleWrappedRecordEnvelope(message.content)
    if (!envelope) {
        return { message, kind: 'event', nativeSeq, nativeUuid: entryUuidFromMeta, toolCallIds: [] }
    }

    const body = isObject(envelope.content) ? envelope.content : null
    if (envelope.role === 'user') {
        let text: string | undefined
        if (body && typeof body.text === 'string') {
            text = body.text
        } else if (typeof envelope.content === 'string') {
            text = envelope.content
        }
        return {
            message,
            kind: 'user',
            nativeSeq,
            nativeUuid: entryUuidFromMeta,
            ...(text !== undefined ? { text, textDigest: digestMessageText(text) } : {}),
            toolCallIds: []
        }
    }

    if (envelope.role === 'agent' || envelope.role === 'assistant') {
        if (!body) {
            return { message, kind: 'assistant', nativeSeq, nativeUuid: entryUuidFromMeta, toolCallIds: [] }
        }
        if (body.type === 'event') {
            return { message, kind: 'event', nativeSeq, nativeUuid: entryUuidFromMeta, toolCallIds: [] }
        }
        if (body.type === AGENT_MESSAGE_PAYLOAD_TYPE && isObject(body.data)) {
            const data = body.data
            const dataType = typeof data.type === 'string' ? data.type : undefined
            if (dataType === 'token_count') {
                return { message, kind: 'event', nativeSeq, agentDataType: dataType, toolCallIds: [] }
            }
            if (dataType === 'tool-call-result') {
                const callId = typeof data.callId === 'string' && data.callId.length > 0 ? data.callId : undefined
                return {
                    message,
                    kind: 'tool_result',
                    nativeSeq,
                    agentDataType: dataType,
                    toolCallIds: callId ? [callId] : []
                }
            }
            if (dataType === 'tool-call') {
                const callId = typeof data.callId === 'string' && data.callId.length > 0 ? data.callId : undefined
                return {
                    message,
                    kind: 'assistant',
                    nativeSeq,
                    agentDataType: dataType,
                    toolCallIds: callId ? [callId] : []
                }
            }
            const text = typeof data.message === 'string' ? data.message : undefined
            const agentMessageId = typeof data.id === 'string' && data.id.length > 0 ? data.id : undefined
            return {
                message,
                kind: 'assistant',
                nativeSeq,
                agentDataType: dataType,
                agentMessageId,
                ...(text !== undefined ? { text, textDigest: digestMessageText(text) } : {}),
                toolCallIds: []
            }
        }
        if (body.type === 'output' && isObject(body.data)) {
            const data = body.data
            const nativeUuid = typeof data.uuid === 'string' && data.uuid.length > 0
                ? data.uuid
                : entryUuidFromMeta
            if (data.type === 'system' || data.type === 'summary' || data.type === 'result') {
                return { message, kind: 'event', nativeSeq, nativeUuid, toolCallIds: [] }
            }
            if (data.type === 'assistant') {
                const msg = isObject(data.message) ? data.message : null
                const anthropicMessageId = msg && typeof msg.id === 'string' && msg.id.length > 0
                    ? msg.id
                    : undefined
                const blocks = msg && Array.isArray(msg.content) ? msg.content : []
                const toolCallIds: string[] = []
                for (const block of blocks) {
                    if (isObject(block) && block.type === 'tool_use' && typeof block.id === 'string' && block.id.length > 0) {
                        toolCallIds.push(block.id)
                    }
                }
                const text = typeof msg?.content === 'string'
                    ? msg.content
                    : extractTextFromBlocks(blocks)
                return {
                    message,
                    kind: 'assistant',
                    nativeSeq,
                    nativeUuid,
                    anthropicMessageId,
                    ...(text.length > 0 ? { text, textDigest: digestMessageText(text) } : {}),
                    toolCallIds
                }
            }
            if (data.type === 'user') {
                const msg = isObject(data.message) ? data.message : null
                const blocks = msg && Array.isArray(msg.content) ? msg.content : []
                const toolCallIds: string[] = []
                for (const block of blocks) {
                    if (isObject(block) && block.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id.length > 0) {
                        toolCallIds.push(block.tool_use_id)
                    }
                }
                if (toolCallIds.length > 0 || data.toolUseResult !== undefined) {
                    return {
                        message,
                        kind: 'tool_result',
                        nativeSeq,
                        nativeUuid,
                        toolCallIds
                    }
                }
                return { message, kind: 'event', nativeSeq, nativeUuid, toolCallIds: [] }
            }
        }
        // Generic assistant text fallback
        const text = typeof body.text === 'string' ? body.text : undefined
        return {
            message,
            kind: 'assistant',
            nativeSeq,
            nativeUuid: entryUuidFromMeta,
            ...(text !== undefined ? { text, textDigest: digestMessageText(text) } : {}),
            toolCallIds: []
        }
    }

    return { message, kind: 'event', nativeSeq, nativeUuid: entryUuidFromMeta, toolCallIds: [] }
}

/**
 * Compute the Hub-side deletion closure for `targetMessageId` over all stored messages
 * of a session, enforcing tool_use<->tool_result pairing and role-alternation / no-leading-assistant
 * invariants. Pure function: mutates nothing.
 */
export function computeMessageDeletionClosure(
    allMessages: readonly StoredMessage[],
    targetMessageId: string,
    mode: 'message' | 'turn',
    metadata?: Metadata | null
): MessageDeletionClosureResult {
    const rawTarget = allMessages.find((m) => m.id === targetMessageId)
    if (!rawTarget) {
        return { ok: false, code: 'not_found', error: `Message not found: ${targetMessageId}` }
    }
    if (rawTarget.invokedAt == null) {
        return {
            ok: false,
            code: 'queued_message',
            error: 'Cannot delete an uninvoked queued message via context delete; use queue cancellation instead'
        }
    }

    const invoked = allMessages
        .filter((m) => m.invokedAt != null)
        .sort(byDisplayPosition)

    // Classify rows and assign turnIndex and assistant step groups within each turn.
    const classified: ClassifiedRow[] = []
    let currentTurnIndex = -1
    let userTurnCount = 0
    let stepIndexInTurn = -1
    let currentStepGroupKey: string | undefined
    let currentStepHasMessage = false
    let currentStepHasToolCall = false
    let currentStepNativeSeq: number | undefined
    let currentStepAnthropicId: string | undefined
    let lastWasToolResult = false

    for (let i = 0; i < invoked.length; i += 1) {
        const base = classifyStoredMessage(invoked[i]!, metadata)
        if (base.kind === 'user') {
            currentTurnIndex = userTurnCount
            userTurnCount += 1
            stepIndexInTurn = -1
            currentStepGroupKey = undefined
            currentStepHasMessage = false
            currentStepHasToolCall = false
            currentStepNativeSeq = undefined
            currentStepAnthropicId = undefined
            lastWasToolResult = false
            classified.push({
                ...base,
                index: i,
                turnIndex: currentTurnIndex
            })
            continue
        }

        const effectiveTurn = Math.max(currentTurnIndex, 0)
        if (base.kind === 'event') {
            classified.push({
                ...base,
                index: i,
                turnIndex: effectiveTurn
            })
            continue
        }

        if (base.kind === 'tool_result') {
            lastWasToolResult = true
            classified.push({
                ...base,
                index: i,
                turnIndex: effectiveTurn,
                stepIndex: Math.max(stepIndexInTurn, 0)
            })
            continue
        }

        // base.kind === 'assistant'
        let startNewStep = false
        if (currentStepGroupKey === undefined || lastWasToolResult) {
            startNewStep = true
        } else if (base.anthropicMessageId && currentStepAnthropicId) {
            startNewStep = base.anthropicMessageId !== currentStepAnthropicId
        } else if (base.nativeSeq !== undefined && currentStepNativeSeq !== undefined) {
            // Imported DSH rows with the same event seq belong to the same assistant/message;
            // tool/call events have a higher seq right after assistant/message and stay in the same step
            // until a tool/result arrives.
            if (base.agentDataType === 'tool-call') {
                startNewStep = false
            } else {
                startNewStep = base.nativeSeq !== currentStepNativeSeq
            }
        } else if (base.agentDataType === 'message' && currentStepHasMessage && !currentStepHasToolCall) {
            // Two distinct standalone text assistant messages with no tool call between them:
            // treat as separate steps unless they share the exact same stream id.
            startNewStep = true
        } else if (base.agentDataType === 'reasoning' && (currentStepHasMessage || currentStepHasToolCall)) {
            startNewStep = true
        }

        if (startNewStep) {
            stepIndexInTurn += 1
            currentStepGroupKey = base.anthropicMessageId
                ? `t${effectiveTurn}:msg:${base.anthropicMessageId}`
                : `t${effectiveTurn}:step:${stepIndexInTurn}`
            currentStepHasMessage = false
            currentStepHasToolCall = false
            currentStepNativeSeq = base.nativeSeq
            currentStepAnthropicId = base.anthropicMessageId
        }
        if (base.agentDataType === 'message' || (base.text && base.agentDataType !== 'reasoning')) {
            currentStepHasMessage = true
        }
        if (base.agentDataType === 'tool-call' || base.toolCallIds.length > 0) {
            currentStepHasToolCall = true
        }
        lastWasToolResult = false

        classified.push({
            ...base,
            index: i,
            turnIndex: effectiveTurn,
            stepIndex: stepIndexInTurn,
            stepGroupKey: currentStepGroupKey
        })
    }

    const targetRow = classified.find((row) => row.message.id === targetMessageId)
    if (!targetRow) {
        return { ok: false, code: 'not_found', error: `Message not found: ${targetMessageId}` }
    }
    if (targetRow.kind === 'event') {
        return { ok: false, code: 'invalid_request', error: 'System/event rows cannot be deleted directly' }
    }

    const selectedIndices = new Set<number>()
    let expandedReason: DeleteExpandedReason | undefined

    const selectAssistantStepAndToolPairs = (seedIndex: number) => {
        const seed = classified[seedIndex]!
        const turnIndex = seed.turnIndex
        const turnRows = classified.filter((r) => r.turnIndex === turnIndex && r.kind !== 'user' && r.kind !== 'event')

        const queue: number[] = [seedIndex]
        const visited = new Set<number>([seedIndex])
        let addedToolPair = false

        const enqueue = (idx: number, isToolPair: boolean) => {
            if (!visited.has(idx)) {
                visited.add(idx)
                queue.push(idx)
                if (isToolPair) addedToolPair = true
            }
        }

        while (queue.length > 0) {
            const idx = queue.shift()!
            const row = classified[idx]!
            selectedIndices.add(idx)

            // Same assistant response step (e.g. shared Anthropic message.id or same DSH step).
            if (row.kind === 'assistant' && row.stepGroupKey) {
                for (const peer of turnRows) {
                    if (peer.kind === 'assistant' && peer.stepGroupKey === row.stepGroupKey) {
                        enqueue(peer.index, false)
                    }
                }
            }

            // Paired tool calls <-> tool results.
            if (row.toolCallIds.length > 0) {
                const callSet = new Set(row.toolCallIds)
                for (const peer of classified) {
                    if (peer.index === idx || peer.toolCallIds.length === 0) continue
                    if (peer.toolCallIds.some((id) => callSet.has(id))) {
                        enqueue(peer.index, peer.kind !== row.kind)
                    }
                }
            }
        }

        if (addedToolPair) {
            expandedReason = 'tool_pair'
        }
    }

    if (targetRow.kind === 'user') {
        selectedIndices.add(targetRow.index)

        // Gather following conversation rows belonging to this user turn (up to next user row).
        const followingTurnConversation: ClassifiedRow[] = []
        for (let i = targetRow.index + 1; i < classified.length; i += 1) {
            const row = classified[i]!
            if (row.kind === 'user') break
            if (row.kind === 'assistant' || row.kind === 'tool_result') {
                followingTurnConversation.push(row)
            }
        }
        const hasFollowingAssistant = followingTurnConversation.length > 0

        // Find the immediately preceding conversation row before this user row.
        let prevConversation: ClassifiedRow | undefined
        for (let i = targetRow.index - 1; i >= 0; i -= 1) {
            const row = classified[i]!
            if (row.kind !== 'event') {
                prevConversation = row
                break
            }
        }
        const isFirstConversationRow = prevConversation === undefined
        const precededByAssistant = prevConversation !== undefined
            && (prevConversation.kind === 'assistant' || prevConversation.kind === 'tool_result')

        if (hasFollowingAssistant) {
            if (isFirstConversationRow) {
                for (const row of followingTurnConversation) selectedIndices.add(row.index)
                expandedReason = 'turn_root'
            } else if (mode === 'turn') {
                for (const row of followingTurnConversation) selectedIndices.add(row.index)
                expandedReason = 'turn_root'
            } else if (precededByAssistant) {
                for (const row of followingTurnConversation) selectedIndices.add(row.index)
                expandedReason = 'role_alternation'
            }
            // Otherwise prevConversation.kind === 'user' and mode === 'message':
            // deleting this single user row leaves `[prevUser, followingAssistant]` which is valid!
        }
    } else {
        // Target is 'assistant' or 'tool_result'
        if (mode === 'turn') {
            // Find the owning user row for this turn (if any) and include the full turn.
            const ownerUser = classified.find((r) => r.kind === 'user' && r.turnIndex === targetRow.turnIndex)
            if (ownerUser) {
                selectedIndices.add(ownerUser.index)
                for (let i = ownerUser.index + 1; i < classified.length; i += 1) {
                    const row = classified[i]!
                    if (row.kind === 'user') break
                    if (row.kind === 'assistant' || row.kind === 'tool_result') {
                        selectedIndices.add(row.index)
                    }
                }
                expandedReason = 'turn_root'
            } else {
                selectAssistantStepAndToolPairs(targetRow.index)
            }
        } else {
            selectAssistantStepAndToolPairs(targetRow.index)
        }
    }

    const orderedSelected = [...selectedIndices]
        .sort((a, b) => a - b)
        .map((idx) => classified[idx]!)

    const deletedMessages = orderedSelected.map((row) => row.message)
    const deletedMessageIds = deletedMessages.map((m) => m.id)
    const nativeTargets: NativeDeleteTarget[] = orderedSelected.map((row) => ({
        role: row.kind === 'tool_result' ? 'tool' : (row.kind === 'user' ? 'user' : 'assistant'),
        messageId: row.message.id,
        ...(row.message.localId !== null ? { localId: row.message.localId } : {}),
        ...(row.nativeUuid ? { nativeUuid: row.nativeUuid } : {}),
        ...(row.anthropicMessageId ? { anthropicMessageId: row.anthropicMessageId } : {}),
        ...(row.nativeSeq !== undefined ? { nativeSeq: row.nativeSeq } : {}),
        turnIndex: row.turnIndex,
        ...(row.stepIndex !== undefined ? { stepIndex: row.stepIndex } : {}),
        ...(row.textDigest ? { textDigest: row.textDigest } : {}),
        ...(row.text !== undefined ? { text: row.text.slice(0, 512) } : {}),
        ...(row.toolCallIds.length > 0 ? { toolCallIds: row.toolCallIds } : {})
    }))

    return {
        ok: true,
        deletedMessages,
        deletedMessageIds,
        ...(expandedReason ? { expandedReason } : {}),
        nativeTargets,
        totalUserTurns: userTurnCount
    }
}
