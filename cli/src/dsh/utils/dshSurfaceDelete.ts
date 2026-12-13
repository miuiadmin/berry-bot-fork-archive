import { createHash, randomUUID } from 'node:crypto'
import type { DeleteMessagesRpcErrorCode, DeleteMessagesRpcRequest, NativeDeleteTarget } from '@hapi/protocol/schemas'

export type DshSurfaceOp =
    | 'append'
    | { op: 'replace'; startSeq: number; endSeq: number }

export type DshEventLike = {
    type: string
    seq: number
    time: number
    data?: unknown
    surfaceOp?: DshSurfaceOp
    sourceEventSeqs?: number[]
}

export type DshDeveloperReplaceEvent = {
    type: 'developer/message'
    seq: number
    time: number
    data: {
        turn: number
        step: number
        message: {
            id: string
            role: 'developer'
            content: []
            source: { kind: 'hapi-delete-messages' }
        }
    }
    surfaceOp: { op: 'replace'; startSeq: number; endSeq: number }
    sourceEventSeqs: number[]
}

export type DshSurfaceReplacement = {
    seq: number
    startSeq: number
    endSeq: number
    shadowedSeqs: number[]
    isDeletion: boolean
    isCompaction: boolean
}

export type DshSurfaceFold = {
    /** Current surface event sequences in model-visible order. */
    nodes: number[]
    /** Map from event seq to event object. */
    bySeq: Map<number, DshEventLike>
    /** Replacement operations in log order. */
    replacements: DshSurfaceReplacement[]
    /** All seqs shadowed by any surface replacement. */
    shadowedSeqs: Set<number>
    /** Seqs shadowed specifically by a non-deletion replacement (e.g. compaction). */
    compactionShadowedSeqs: Set<number>
}

export type DshDeletePlanResult =
    | {
        ok: true
        replacements: DshDeveloperReplaceEvent[]
        shadowedSeqs: number[]
    }
    | {
        ok: false
        code: DeleteMessagesRpcErrorCode
        error: string
    }

const SURFACE_EVENT_TYPES = new Set([
    'system/message',
    'developer/message',
    'user/message',
    'assistant/message',
    'tool/result'
])

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null
}

function isReplaceSurfaceOp(op: unknown): op is { op: 'replace'; startSeq: number; endSeq: number } {
    const rec = asRecord(op)
    return rec !== null
        && rec.op === 'replace'
        && typeof rec.startSeq === 'number'
        && Number.isSafeInteger(rec.startSeq)
        && rec.startSeq >= 0
        && typeof rec.endSeq === 'number'
        && Number.isSafeInteger(rec.endSeq)
        && rec.endSeq >= 0
}

function digestText(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex')
}

function extractTextBlocks(blocks: unknown): string {
    if (!Array.isArray(blocks)) return ''
    const parts: string[] = []
    for (const block of blocks) {
        const rec = asRecord(block)
        if (!rec) continue
        if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.length > 0) {
            parts.push(rec.text)
        }
    }
    return parts.join('')
}

function extractAssistantToolCallIds(event: DshEventLike): string[] {
    if (event.type !== 'assistant/message') return []
    const data = asRecord(event.data)
    const msg = asRecord(data?.message)
    const blocks = msg?.content
    if (!Array.isArray(blocks)) return []
    const ids: string[] = []
    for (const block of blocks) {
        const rec = asRecord(block)
        if (rec && rec.type === 'tool-call' && typeof rec.id === 'string' && rec.id.length > 0) {
            ids.push(rec.id)
        }
    }
    return ids
}

function extractAssistantText(event: DshEventLike): string {
    if (event.type !== 'assistant/message') return ''
    const data = asRecord(event.data)
    const msg = asRecord(data?.message)
    return extractTextBlocks(msg?.content)
}

function extractAssistantReasoning(event: DshEventLike): string {
    if (event.type !== 'assistant/message') return ''
    const data = asRecord(event.data)
    const msg = asRecord(data?.message)
    const blocks = msg?.content
    if (!Array.isArray(blocks)) return ''
    const parts: string[] = []
    for (const block of blocks) {
        const rec = asRecord(block)
        if (rec && rec.type === 'reasoning' && typeof rec.text === 'string' && rec.text.length > 0) {
            parts.push(rec.text)
        }
    }
    return parts.join('')
}

function extractToolResultCallId(event: DshEventLike): string | null {
    if (event.type !== 'tool/result') return null
    const data = asRecord(event.data)
    const msg = asRecord(data?.message)
    return typeof msg?.toolCallId === 'string' && msg.toolCallId.length > 0 ? msg.toolCallId : null
}

function isOperatorUserMessage(event: DshEventLike): boolean {
    if (event.type !== 'user/message') return false
    const data = asRecord(event.data)
    const source = asRecord(data?.source)
    return source?.kind === 'user'
}

export function isEmptyDeveloperMessage(event: DshEventLike): boolean {
    if (event.type !== 'developer/message') return false
    const data = asRecord(event.data)
    const msg = asRecord(data?.message)
    return msg?.role === 'developer' && Array.isArray(msg.content) && msg.content.length === 0
}

/**
 * Canonical surface fold mirroring `@deepseek-ai/dsh-session`'s `foldSurface`.
 * Replays `append` and `{ op: 'replace', startSeq, endSeq }` over a contiguous
 * event log and protects surface node 0 when it is a `system/message`.
 */
export function foldDshSurface(events: readonly DshEventLike[]): DshSurfaceFold {
    const nodes: number[] = []
    const bySeq = new Map<number, DshEventLike>()
    const replacements: DshSurfaceReplacement[] = []
    const shadowedSeqs = new Set<number>()
    const compactionShadowedSeqs = new Set<number>()

    for (const event of events) {
        if (typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq) || event.seq < 0) continue
        bySeq.set(event.seq, event)
        if (!SURFACE_EVENT_TYPES.has(event.type)) continue
        const op = event.surfaceOp ?? 'append'
        if (op === 'append') {
            nodes.push(event.seq)
            continue
        }
        if (!isReplaceSurfaceOp(op)) {
            throw new Error(`Invalid surfaceOp on ${event.type} at seq ${event.seq}`)
        }
        const startIdx = nodes.indexOf(op.startSeq)
        const endIdx = nodes.indexOf(op.endSeq)
        if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
            throw new Error(`Invalid surface replace range [${op.startSeq}, ${op.endSeq}] at seq ${event.seq}`)
        }
        const shadowed = nodes.slice(startIdx, endIdx + 1)
        if (startIdx === 0) {
            const head = bySeq.get(nodes[0]!)
            if (head?.type === 'system/message' && (event.type !== 'system/message' || shadowed.length !== 1)) {
                throw new Error('surface replace: node 0 holds the system prompt and may be rewritten only by a system/message over exactly that node')
            }
        }
        const isDeletion = isEmptyDeveloperMessage(event)
        // Compaction summary replaces a range with a non-operator user/message (or non-deletion replace
        // covering more than one node / a user/assistant node). Single-node tool/result prunes are NOT
        // pre-compaction blocks for other turns, whereas summary compaction replaces a multi-node history span.
        const isCompaction = !isDeletion
            && event.type !== 'system/message'
            && !(event.type === 'tool/result' && shadowed.length === 1)

        nodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
        for (const s of shadowed) {
            shadowedSeqs.add(s)
            if (isCompaction) compactionShadowedSeqs.add(s)
        }
        replacements.push({
            seq: event.seq,
            startSeq: op.startSeq,
            endSeq: op.endSeq,
            shadowedSeqs: shadowed,
            isDeletion,
            isCompaction
        })
    }

    return { nodes, bySeq, replacements, shadowedSeqs, compactionShadowedSeqs }
}

/**
 * Derive model-visible messages from the folded surface, mirroring
 * `@deepseek-ai/dsh-session`'s `deriveEventMessage` (empty developer/system/assistant
 * nodes project to null and emit no wire message).
 */
export function deriveDshSurfaceEvents(events: readonly DshEventLike[]): DshEventLike[] {
    const fold = foldDshSurface(events)
    const derived: DshEventLike[] = []
    for (const seq of fold.nodes) {
        const event = fold.bySeq.get(seq)
        if (!event) continue
        if (event.type === 'system/message' || event.type === 'developer/message' || event.type === 'assistant/message') {
            const data = asRecord(event.data)
            const msg = asRecord(data?.message)
            if (!Array.isArray(msg?.content) || msg.content.length === 0) continue
        }
        derived.push(event)
    }
    return derived
}

type SurfaceNodeView = {
    surfaceIdx: number
    seq: number
    event: DshEventLike
    role: 'system' | 'developer' | 'user' | 'injected_user' | 'assistant' | 'tool'
    turnIndex: number
    stepIndex?: number
    text: string
    textDigest?: string
    reasoningText?: string
    reasoningDigest?: string
    toolCallIds: string[]
}

function buildSurfaceViews(fold: DshSurfaceFold): { views: SurfaceNodeView[]; userTurnCount: number } {
    const views: SurfaceNodeView[] = []
    let currentTurnIndex = -1
    let userTurnCount = 0
    let stepIndexInTurn = -1

    for (let surfaceIdx = 0; surfaceIdx < fold.nodes.length; surfaceIdx += 1) {
        const seq = fold.nodes[surfaceIdx]!
        const event = fold.bySeq.get(seq)
        if (!event) continue

        if (event.type === 'system/message') {
            views.push({ surfaceIdx, seq, event, role: 'system', turnIndex: -1, text: '', toolCallIds: [] })
            continue
        }
        if (event.type === 'developer/message') {
            views.push({ surfaceIdx, seq, event, role: 'developer', turnIndex: Math.max(currentTurnIndex, 0), text: '', toolCallIds: [] })
            continue
        }
        if (event.type === 'user/message') {
            const data = asRecord(event.data)
            const text = extractTextBlocks(data?.content)
            if (isOperatorUserMessage(event)) {
                currentTurnIndex = userTurnCount
                userTurnCount += 1
                stepIndexInTurn = -1
                views.push({
                    surfaceIdx,
                    seq,
                    event,
                    role: 'user',
                    turnIndex: currentTurnIndex,
                    text,
                    ...(text.length > 0 ? { textDigest: digestText(text) } : {}),
                    toolCallIds: []
                })
            } else {
                views.push({
                    surfaceIdx,
                    seq,
                    event,
                    role: 'injected_user',
                    turnIndex: Math.max(currentTurnIndex, 0),
                    text,
                    toolCallIds: []
                })
            }
            continue
        }
        if (event.type === 'assistant/message') {
            stepIndexInTurn += 1
            const text = extractAssistantText(event)
            const reasoningText = extractAssistantReasoning(event)
            const toolCallIds = extractAssistantToolCallIds(event)
            views.push({
                surfaceIdx,
                seq,
                event,
                role: 'assistant',
                turnIndex: Math.max(currentTurnIndex, 0),
                stepIndex: stepIndexInTurn,
                text,
                ...(text.length > 0 ? { textDigest: digestText(text) } : {}),
                ...(reasoningText.length > 0 ? { reasoningText, reasoningDigest: digestText(reasoningText) } : {}),
                toolCallIds
            })
            continue
        }
        if (event.type === 'tool/result') {
            const callId = extractToolResultCallId(event)
            views.push({
                surfaceIdx,
                seq,
                event,
                role: 'tool',
                turnIndex: Math.max(currentTurnIndex, 0),
                stepIndex: Math.max(stepIndexInTurn, 0),
                text: '',
                toolCallIds: callId ? [callId] : []
            })
        }
    }
    return { views, userTurnCount }
}

/**
 * Check whether a target matches an event that was shadowed by an earlier compaction
 * replacement (so we can return `pre_compaction` deterministically instead of `not_found`).
 */
function matchesCompactionShadowedEvent(
    events: readonly DshEventLike[],
    fold: DshSurfaceFold,
    target: NativeDeleteTarget
): boolean {
    if (fold.compactionShadowedSeqs.size === 0) return false
    if (target.nativeSeq !== undefined && fold.compactionShadowedSeqs.has(target.nativeSeq)) {
        return true
    }

    let rawTurnIndex = -1
    let rawStepIndex = -1
    for (const event of events) {
        if (!SURFACE_EVENT_TYPES.has(event.type)) continue
        if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
        const isShadowed = fold.compactionShadowedSeqs.has(event.seq)

        if (event.type === 'user/message' && isOperatorUserMessage(event)) {
            rawTurnIndex += 1
            rawStepIndex = -1
            if (isShadowed && target.role === 'user') {
                const text = extractTextBlocks(asRecord(event.data)?.content)
                if (target.textDigest && text && digestText(text) === target.textDigest) return true
                if (rawTurnIndex === target.turnIndex) return true
            }
            continue
        }
        if (event.type === 'assistant/message') {
            rawStepIndex += 1
            if (isShadowed && target.role === 'assistant') {
                const callIds = extractAssistantToolCallIds(event)
                if (target.toolCallIds?.some((id) => callIds.includes(id))) return true
                const text = extractAssistantText(event)
                if (target.textDigest && text && digestText(text) === target.textDigest) return true
                if (rawTurnIndex === target.turnIndex && (target.stepIndex === undefined || rawStepIndex === target.stepIndex)) return true
            }
            continue
        }
        if (event.type === 'tool/result') {
            const callId = extractToolResultCallId(event)
            if (isShadowed && target.role === 'tool' && callId && target.toolCallIds?.includes(callId)) {
                return true
            }
        }
    }
    return false
}

function findTurnStepMeta(events: readonly DshEventLike[], upToSeq: number): { turn: number; step: number } {
    let turn = 1
    let step = 1
    for (const event of events) {
        if (event.seq > upToSeq) break
        const data = asRecord(event.data)
        if (typeof data?.turn === 'number' && Number.isSafeInteger(data.turn) && data.turn >= 1) {
            turn = data.turn
        }
        if (typeof data?.step === 'number' && Number.isSafeInteger(data.step) && data.step >= 1) {
            step = data.step
        }
    }
    return { turn, step }
}

/**
 * Plan the minimal contiguous `surfaceOp: replace` empty `developer/message` event(s)
 * needed to excise `request.targets` from a DSH session's derived surface.
 *
 * Enforces:
 * - Node 0 `system/message` protection (`system_node_protected`).
 * - Pre-compaction deletion refusal (`pre_compaction`).
 * - `tool-call` <-> `tool/result` pair closure on the derived surface.
 * - Role-alternation / no-leading-assistant validity on the surviving surface.
 */
export function planDshSurfaceDelete(
    events: readonly DshEventLike[],
    request: DeleteMessagesRpcRequest,
    now: number = Date.now()
): DshDeletePlanResult {
    let fold: DshSurfaceFold
    try {
        fold = foldDshSurface(events)
    } catch (error) {
        return {
            ok: false,
            code: 'failed',
            error: error instanceof Error ? error.message : String(error)
        }
    }

    if (fold.nodes.length === 0) {
        return { ok: false, code: 'not_found', error: 'DSH session surface is empty' }
    }

    const headEvent = fold.bySeq.get(fold.nodes[0]!)
    const hasSystemHead = headEvent?.type === 'system/message'
    const { views, userTurnCount } = buildSurfaceViews(fold)

    // When a compaction replaced earlier turns, Hub may still hold those pre-compaction
    // user turns so Hub's turnIndex can be shifted by (totalUserTurns - userTurnCount).
    const turnOffset = (request.totalUserTurns !== undefined && request.totalUserTurns > userTurnCount)
        ? request.totalUserTurns - userTurnCount
        : 0

    const selectedSurfaceIndices = new Set<number>()

    for (const target of request.targets) {
        // 1. Direct nativeSeq check (including node 0 guard and pre-compaction check).
        if (target.nativeSeq !== undefined) {
            if (hasSystemHead && target.nativeSeq === fold.nodes[0]) {
                return {
                    ok: false,
                    code: 'system_node_protected',
                    error: 'Cannot replace surface node 0 (system prompt)'
                }
            }
            const directView = views.find((v) => v.seq === target.nativeSeq)
            if (directView) {
                selectedSurfaceIndices.add(directView.surfaceIdx)
                continue
            }
            if (fold.compactionShadowedSeqs.has(target.nativeSeq) || fold.shadowedSeqs.has(target.nativeSeq)) {
                return {
                    ok: false,
                    code: 'pre_compaction',
                    error: `Target event seq ${target.nativeSeq} was already shadowed by an earlier compaction or replacement`
                }
            }
            return { ok: false, code: 'not_found', error: `DSH surface event seq ${target.nativeSeq} not found` }
        }

        // 2. Check pre-compaction shadowing before attempting surface match.
        if (matchesCompactionShadowedEvent(events, fold, target)) {
            return {
                ok: false,
                code: 'pre_compaction',
                error: 'Cannot delete messages before a compaction boundary'
            }
        }

        // 3. Match by toolCallIds when present.
        if (target.toolCallIds && target.toolCallIds.length > 0) {
            const want = new Set(target.toolCallIds)
            const matched = views.filter((v) =>
                (target.role === 'tool' ? v.role === 'tool' : v.role === 'assistant')
                && v.toolCallIds.some((id) => want.has(id))
            )
            if (matched.length > 0) {
                for (const m of matched) selectedSurfaceIndices.add(m.surfaceIdx)
                continue
            }
        }

        // 4. Match by role + turnIndex (+ stepIndex / textDigest).
        const adjustedTurnIndex = target.turnIndex - turnOffset
        const roleMatches = views.filter((v) => {
            if (target.role === 'user') return v.role === 'user'
            if (target.role === 'assistant') return v.role === 'assistant'
            return v.role === 'tool'
        })

        // Prefer exact turnIndex (or adjustedTurnIndex after compaction) + textDigest/stepIndex.
        const candidateTurnIndices = turnOffset > 0
            ? [adjustedTurnIndex, target.turnIndex]
            : [target.turnIndex]

        let matchedView: SurfaceNodeView | undefined
        for (const candidateTurn of candidateTurnIndices) {
            if (candidateTurn < 0) continue
            const inTurn = roleMatches.filter((v) => v.turnIndex === candidateTurn)
            if (inTurn.length === 0) continue
            if (target.textDigest) {
                matchedView = inTurn.find((v) => v.textDigest === target.textDigest || v.reasoningDigest === target.textDigest)
                if (matchedView) break
            }
            if (target.stepIndex !== undefined) {
                matchedView = inTurn.find((v) => v.stepIndex === target.stepIndex)
                if (matchedView) break
            }
            if (inTurn.length === 1) {
                matchedView = inTurn[0]
                break
            }
        }

        // Fallback: unique textDigest match across surviving surface of the same role.
        if (!matchedView && target.textDigest) {
            const byDigest = roleMatches.filter((v) => v.textDigest === target.textDigest || v.reasoningDigest === target.textDigest)
            if (byDigest.length === 1) {
                matchedView = byDigest[0]
            } else if (byDigest.length > 1) {
                return { ok: false, code: 'ambiguous_match', error: `Ambiguous DSH surface match for message ${target.messageId}` }
            }
        }

        if (!matchedView) {
            return {
                ok: false,
                code: 'not_found',
                error: `Could not locate DSH surface node for message ${target.messageId}`
            }
        }

        selectedSurfaceIndices.add(matchedView.surfaceIdx)
    }

    if (selectedSurfaceIndices.size === 0) {
        return { ok: false, code: 'not_found', error: 'No DSH surface nodes matched deletion targets' }
    }

    // Close assistant tool-call <-> tool/result pairs on the derived surface.
    const queue = [...selectedSurfaceIndices]
    while (queue.length > 0) {
        const idx = queue.shift()!
        const view = views[idx]
        if (!view || view.toolCallIds.length === 0) continue
        const callSet = new Set(view.toolCallIds)
        for (const peer of views) {
            if (selectedSurfaceIndices.has(peer.surfaceIdx)) continue
            if ((peer.role === 'assistant' || peer.role === 'tool') && peer.toolCallIds.some((id) => callSet.has(id))) {
                selectedSurfaceIndices.add(peer.surfaceIdx)
                queue.push(peer.surfaceIdx)
            }
        }
    }

    // If a turn's user message and assistant message(s) are both selected, also include
    // any turn-internal injected_user / empty developer nodes sitting strictly between
    // them so the whole turn collapses into one clean contiguous surfaceOp: replace.
    const byTurn = new Map<number, number[]>()
    for (const idx of selectedSurfaceIndices) {
        const view = views[idx]
        if (!view || view.turnIndex < 0) continue
        let list = byTurn.get(view.turnIndex)
        if (!list) {
            list = []
            byTurn.set(view.turnIndex, list)
        }
        list.push(idx)
    }
    for (const [, idxs] of byTurn) {
        if (idxs.length < 2) continue
        const minIdx = Math.min(...idxs)
        const maxIdx = Math.max(...idxs)
        for (let i = minIdx + 1; i < maxIdx; i += 1) {
            const v = views[i]
            if (v && (v.role === 'injected_user' || (v.role === 'developer' && isEmptyDeveloperMessage(v.event)))) {
                selectedSurfaceIndices.add(i)
            }
        }
    }

    // Protect surface node 0 when it is a system/message.
    if (hasSystemHead && selectedSurfaceIndices.has(0)) {
        return {
            ok: false,
            code: 'system_node_protected',
            error: 'Cannot replace surface node 0 (system prompt)'
        }
    }

    // Verify surviving model-visible surface has no leading assistant and no invalid consecutive assistants.
    const survivingConversation = views.filter((v) =>
        !selectedSurfaceIndices.has(v.surfaceIdx)
        && (v.role === 'user' || v.role === 'assistant' || v.role === 'tool')
    )
    if (survivingConversation.length > 0 && survivingConversation[0]!.role === 'assistant') {
        return {
            ok: false,
            code: 'role_alternation_invalid',
            error: 'Deleting selected message(s) would leave a leading assistant message'
        }
    }
    for (let i = 1; i < survivingConversation.length; i += 1) {
        if (survivingConversation[i - 1]!.role === 'assistant' && survivingConversation[i]!.role === 'assistant') {
            return {
                ok: false,
                code: 'role_alternation_invalid',
                error: 'Deleting selected message(s) would leave two adjacent assistant messages'
            }
        }
    }

    // Group selected surface indices into contiguous spans [startIdx, endIdx].
    const sortedIndices = [...selectedSurfaceIndices].sort((a, b) => a - b)
    const spans: Array<{ startIdx: number; endIdx: number }> = []
    for (const idx of sortedIndices) {
        const last = spans[spans.length - 1]
        if (last && idx === last.endIdx + 1) {
            last.endIdx = idx
        } else {
            spans.push({ startIdx: idx, endIdx: idx })
        }
    }

    let nextSeq = events.length > 0 ? Math.max(...events.map((e) => e.seq)) + 1 : 0
    const replacements: DshDeveloperReplaceEvent[] = []
    const allShadowed: number[] = []

    for (const span of spans) {
        const startSeq = fold.nodes[span.startIdx]!
        const endSeq = fold.nodes[span.endIdx]!
        const shadowed = fold.nodes.slice(span.startIdx, span.endIdx + 1)
        const { turn, step } = findTurnStepMeta(events, endSeq)
        replacements.push({
            type: 'developer/message',
            seq: nextSeq,
            time: now,
            data: {
                turn,
                step,
                message: {
                    id: randomUUID(),
                    role: 'developer',
                    content: [],
                    source: { kind: 'hapi-delete-messages' }
                }
            },
            surfaceOp: { op: 'replace', startSeq, endSeq },
            sourceEventSeqs: shadowed
        })
        nextSeq += 1
        allShadowed.push(...shadowed)
    }

    return { ok: true, replacements, shadowedSeqs: allShadowed }
}
