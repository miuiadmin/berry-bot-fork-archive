import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
    deriveDshSurfaceEvents,
    foldDshSurface,
    planDshSurfaceDelete,
    type DshEventLike
} from './dshSurfaceDelete'
import { foldDshLogEvents, foldDshLogText } from './dshSessionLog'

const T0 = 1_700_000_000_000
const MODEL = { kind: 'model', provider: 'deepseek-official', model: 'glm-5.4' }

function sha256(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex')
}

function sysEvent(seq: number, text = 'You are DSH.'): DshEventLike {
    return {
        type: 'system/message',
        seq,
        time: T0 + seq * 1000,
        surfaceOp: 'append',
        data: {
            turn: 1,
            step: 1,
            message: { id: `sys-${seq}`, role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } }
        }
    }
}

function userEvent(seq: number, text: string, sourceKind = 'user'): DshEventLike {
    return {
        type: 'user/message',
        seq,
        time: T0 + seq * 1000,
        surfaceOp: 'append',
        data: {
            id: `u-${seq}`,
            role: 'user',
            content: [{ type: 'text', text }],
            source: { kind: sourceKind }
        }
    }
}

function assistantEvent(seq: number, turn: number, step: number, blocks: unknown[]): DshEventLike {
    return {
        type: 'assistant/message',
        seq,
        time: T0 + seq * 1000,
        surfaceOp: 'append',
        data: {
            turn,
            step,
            message: { id: `a-${seq}`, role: 'assistant', content: blocks, source: MODEL },
            stream: []
        }
    }
}

function toolCallEvent(seq: number, turn: number, step: number, callId: string, name = 'bash'): DshEventLike {
    return {
        type: 'tool/call',
        seq,
        time: T0 + seq * 1000,
        data: { turn, step, callId, name, arguments: '{"cmd":"ls"}' }
    }
}

function toolResultEvent(seq: number, turn: number, step: number, callId: string, text = 'ok'): DshEventLike {
    return {
        type: 'tool/result',
        seq,
        time: T0 + seq * 1000,
        surfaceOp: 'append',
        data: {
            turn,
            step,
            message: {
                id: `tr-${seq}`,
                role: 'tool',
                toolCallId: callId,
                isError: false,
                content: [{ type: 'text', text }],
                source: { kind: 'tool', callId }
            }
        }
    }
}

describe('DSH surfaceOp replace & dshSessionLog folding', () => {
    it('replaces a standalone assistant message with an empty developer/message and removes it from derived surface & log import', async () => {
        const events: DshEventLike[] = [
            sysEvent(0),
            userEvent(1, 'First question'),
            assistantEvent(2, 1, 1, [{ type: 'text', text: 'First answer' }]),
            userEvent(3, 'Second question'),
            assistantEvent(4, 2, 1, [{ type: 'text', text: 'Second answer' }])
        ]

        const plan = planDshSurfaceDelete(events, {
            mode: 'message',
            targets: [{ role: 'assistant', messageId: 'hub-a2', turnIndex: 1, textDigest: sha256('Second answer') }]
        })
        expect(plan.ok).toBe(true)
        if (!plan.ok) return

        expect(plan.replacements).toHaveLength(1)
        expect(plan.replacements[0]).toMatchObject({
            type: 'developer/message',
            seq: 5,
            surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 },
            sourceEventSeqs: [4],
            data: {
                turn: 2,
                step: 1,
                message: { role: 'developer', content: [] }
            }
        })

        const updated = [...events, ...plan.replacements]
        // Derived model surface drops seq 4 completely and keeps system head + u1 + a1 + u2!
        expect(deriveDshSurfaceEvents(updated).map((e) => e.seq)).toEqual([0, 1, 2, 3])

        // Re-importing through dshSessionLog never resurrects the deleted assistant reply!
        const foldedSync = foldDshLogEvents(updated, 'sess-1')
        expect(foldedSync.map((m) => m.localId)).toEqual(['dsh:sess-1:1', 'dsh:sess-1:2', 'dsh:sess-1:3'])

        const jsonlText = updated.map((e) => JSON.stringify(e)).join('\n') + '\n'
        const foldedAsync = await foldDshLogText(jsonlText, 'sess-1')
        expect(foldedAsync.messages.map((m) => m.localId)).toEqual(['dsh:sess-1:1', 'dsh:sess-1:2', 'dsh:sess-1:3'])
        expect(foldedAsync.lastUserMessage).toBe('Second question')
    })

    it('expands assistant tool-call + tool/result pairs and removes paired tool/call rows during log folding', () => {
        const events: DshEventLike[] = [
            sysEvent(0),
            userEvent(1, 'List files'),
            assistantEvent(2, 1, 1, [{ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"cmd":"ls"}' }]),
            toolCallEvent(3, 1, 1, 'call-1'),
            toolResultEvent(4, 1, 1, 'call-1', 'index.ts'),
            assistantEvent(5, 1, 2, [{ type: 'text', text: 'Here is index.ts' }])
        ]

        const plan = planDshSurfaceDelete(events, {
            mode: 'message',
            targets: [{ role: 'assistant', messageId: 'hub-tc', toolCallIds: ['call-1'], turnIndex: 0 }]
        })
        expect(plan.ok).toBe(true)
        if (!plan.ok) return

        expect(plan.replacements).toHaveLength(1)
        expect(plan.replacements[0]!.surfaceOp).toEqual({ op: 'replace', startSeq: 2, endSeq: 4 })
        expect(plan.replacements[0]!.sourceEventSeqs).toEqual([2, 4])

        const updated = [...events, ...plan.replacements]
        expect(deriveDshSurfaceEvents(updated).map((e) => e.seq)).toEqual([0, 1, 5])

        // Neither the tool/call (seq 3) nor the tool/result (seq 4) resurrects on import!
        const folded = foldDshLogEvents(updated, 'sess-tp')
        expect(folded.map((m) => m.localId)).toEqual(['dsh:sess-tp:1', 'dsh:sess-tp:5'])
    })

    it('collapses a full turn including injected runtime-context into one replace and stays in lockstep on subsequent deletes', () => {
        const events: DshEventLike[] = [
            sysEvent(0),
            userEvent(1, 'Turn 1'),
            userEvent(2, 'runtime context snapshot', 'runtime-context'),
            assistantEvent(3, 1, 1, [{ type: 'text', text: 'Reply 1' }]),
            userEvent(4, 'Turn 2'),
            assistantEvent(5, 2, 1, [{ type: 'text', text: 'Reply 2' }]),
            userEvent(6, 'Turn 3'),
            assistantEvent(7, 3, 1, [{ type: 'text', text: 'Reply 3' }])
        ]

        // Delete Turn 2
        const plan1 = planDshSurfaceDelete(events, {
            mode: 'turn',
            targets: [
                { role: 'user', messageId: 'u2', turnIndex: 1, textDigest: sha256('Turn 2') },
                { role: 'assistant', messageId: 'a2', turnIndex: 1, textDigest: sha256('Reply 2') }
            ]
        })
        expect(plan1.ok).toBe(true)
        if (!plan1.ok) return
        const after1 = [...events, ...plan1.replacements]
        expect(deriveDshSurfaceEvents(after1).map((e) => e.seq)).toEqual([0, 1, 2, 3, 6, 7])

        // Subsequent delete of Turn 3 (now at turnIndex 1 on both Hub and DSH derived surface!)
        const plan2 = planDshSurfaceDelete(after1, {
            mode: 'turn',
            targets: [
                { role: 'user', messageId: 'u3', turnIndex: 1, textDigest: sha256('Turn 3') },
                { role: 'assistant', messageId: 'a3', turnIndex: 1, textDigest: sha256('Reply 3') }
            ]
        })
        expect(plan2.ok).toBe(true)
        if (!plan2.ok) return
        const after2 = [...after1, ...plan2.replacements]
        expect(deriveDshSurfaceEvents(after2).map((e) => e.seq)).toEqual([0, 1, 2, 3])
        expect(foldDshLogEvents(after2, 'sess-seq').map((m) => m.localId)).toEqual(['dsh:sess-seq:1', 'dsh:sess-seq:3'])
    })

    it('protects surface node 0 (system/message) and refuses pre-compaction deletes', () => {
        const eventsWithCompaction: DshEventLike[] = [
            sysEvent(0),
            userEvent(1, 'Old turn 1'),
            assistantEvent(2, 1, 1, [{ type: 'text', text: 'Old reply 1' }]),
            // Compaction replaces seq 1..2 with a compaction summary user/message
            {
                type: 'user/message',
                seq: 3,
                time: T0 + 3000,
                surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 },
                sourceEventSeqs: [1, 2],
                data: {
                    id: 'compact-3',
                    role: 'user',
                    content: [{ type: 'text', text: 'Summary of earlier conversation' }],
                    source: { kind: 'compaction' }
                }
            },
            userEvent(4, 'Fresh turn'),
            assistantEvent(5, 2, 1, [{ type: 'text', text: 'Fresh reply' }])
        ]

        // Attempting to target node 0 (system prompt) is refused.
        const node0 = planDshSurfaceDelete(eventsWithCompaction, {
            mode: 'message',
            targets: [{ role: 'user', messageId: 'sys', nativeSeq: 0, turnIndex: 0 }]
        })
        expect(node0).toMatchObject({ ok: false, code: 'system_node_protected' })

        // foldDshSurface itself also rejects any non-system replacement covering node 0.
        expect(() => foldDshSurface([
            sysEvent(0),
            userEvent(1, 'hi'),
            {
                type: 'developer/message',
                seq: 2,
                time: T0 + 2000,
                surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
                sourceEventSeqs: [0, 1],
                data: { turn: 1, step: 1, message: { id: 'bad', role: 'developer', content: [], source: { kind: 'hapi-delete-messages' } } }
            }
        ])).toThrow(/node 0/)

        // Pre-compaction delete by nativeSeq -> refused with pre_compaction.
        const preCompactBySeq = planDshSurfaceDelete(eventsWithCompaction, {
            mode: 'message',
            targets: [{ role: 'assistant', messageId: 'old-a1', nativeSeq: 2, turnIndex: 0 }]
        })
        expect(preCompactBySeq).toMatchObject({ ok: false, code: 'pre_compaction' })

        // Pre-compaction delete by textDigest/turnIndex (no nativeSeq) -> refused with pre_compaction.
        const preCompactByDigest = planDshSurfaceDelete(eventsWithCompaction, {
            mode: 'message',
            targets: [{ role: 'assistant', messageId: 'old-a1', turnIndex: 0, textDigest: sha256('Old reply 1') }],
            totalUserTurns: 2
        })
        expect(preCompactByDigest).toMatchObject({ ok: false, code: 'pre_compaction' })

        // Post-compaction delete succeeds even when Hub turnIndex includes the compacted earlier turn!
        const postCompact = planDshSurfaceDelete(eventsWithCompaction, {
            mode: 'message',
            targets: [{ role: 'assistant', messageId: 'fresh-a', turnIndex: 1, textDigest: sha256('Fresh reply') }],
            totalUserTurns: 2
        })
        expect(postCompact.ok).toBe(true)
        if (!postCompact.ok) return
        expect(postCompact.replacements[0]!.surfaceOp).toEqual({ op: 'replace', startSeq: 5, endSeq: 5 })
    })
})
