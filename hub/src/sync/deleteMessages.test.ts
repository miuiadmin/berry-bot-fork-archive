import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { DeleteMessagesRpcRequest, DeleteNativeMessagesRpcRequest, DeleteMessagesRpcResponse } from '@hapi/protocol/schemas'
import type { SyncEvent } from '@hapi/protocol/types'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'
import { createMessagesRoutes } from '../web/routes/messages'
import type { WebAppEnv } from '../web/middleware/auth'

function createHarness() {
    const store = new Store(':memory:')
    const emitted: SyncEvent[] = []
    const engine = new SyncEngine(
        store,
        {} as never,
        new RpcRegistry(),
        { broadcast(event: SyncEvent) { emitted.push(event) } } as never
    )
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'default')
        await next()
    })
    app.route('/api', createMessagesRoutes(() => engine))
    return { store, engine, app, emitted }
}

function userMsg(text: string) {
    return { role: 'user', content: { type: 'text', text }, meta: { sentFrom: 'webapp' } }
}

function dshAssistantMsg(text: string, id = 'msg-1') {
    return {
        role: 'agent',
        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'message', message: text, id } },
        meta: { sentFrom: 'cli' }
    }
}

function dshToolCall(callId: string, name = 'bash') {
    return {
        role: 'agent',
        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'tool-call', callId, name, input: { cmd: 'ls' }, status: 'completed' } },
        meta: { sentFrom: 'cli' }
    }
}

function dshToolResult(callId: string, output = 'ok') {
    return {
        role: 'agent',
        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'tool-call-result', callId, output, is_error: false } },
        meta: { sentFrom: 'cli' }
    }
}

function claudeAssistant(uuid: string, msgId: string, blocks: unknown[]) {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'assistant',
                uuid,
                message: { id: msgId, role: 'assistant', content: blocks }
            }
        }
    }
}

function claudeToolResult(uuid: string, callId: string, output = 'done') {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'user',
                uuid,
                message: {
                    role: 'user',
                    content: [{ type: 'tool_result', tool_use_id: callId, content: output }]
                }
            }
        }
    }
}

function addInvokedUser(store: Store, sessionId: string, text: string, localId: string, at: number) {
    const row = store.messages.addMessage(sessionId, userMsg(text), localId, null, at)
    store.messages.markMessagesInvoked(sessionId, [localId], at)
    return store.messages.getMessageById(sessionId, row.id)!
}

describe('SyncEngine.deleteMessages & POST /api/sessions/:id/messages/:messageId/delete', () => {
    it('supports dryRun preview without invoking native RPC or mutating SQLite', async () => {
        const { store, engine, app, emitted } = createHarness()
        try {
            const session = engine.getOrCreateSession('dsh-dryrun', {
                path: '/tmp/proj',
                host: 'localhost',
                flavor: 'dsh',
                machineId: 'machine-1',
                dshSessionId: 'dsh-native-1',
                capabilities: { conversationHistory: { deleteMessage: true } }
            }, null, 'default')
            engine.handleSessionAlive({ sid: session.id, time: Date.now(), mode: 'remote' })

            const t0 = Date.now() - 10_000
            const u1 = addInvokedUser(store, session.id, 'first prompt', 'u1', t0)
            const a1 = store.messages.addMessage(session.id, dshAssistantMsg('first reply', 'm1'), undefined, null, t0 + 10)
            const u2 = addInvokedUser(store, session.id, 'second prompt', 'u2', t0 + 20)
            const a2 = store.messages.addMessage(session.id, dshAssistantMsg('second reply', 'm2'), undefined, null, t0 + 30)

            let rpcCalled = false
            ;(engine as any).rpcGateway.deleteMessages = async () => {
                rpcCalled = true
                return { ok: true, nativeStrategy: 'restarted' }
            }

            const epochBefore = store.messages.getMessageEpoch(session.id)
            const res = await app.request(`/api/sessions/${session.id}/messages/${u1.id}/delete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ dryRun: true, expectedEpoch: epochBefore })
            })

            expect(res.status).toBe(200)
            expect(await res.json()).toEqual({
                ok: true,
                deletedMessageIds: [u1.id, a1.id],
                deletedCount: 2,
                epoch: epochBefore,
                nativeStrategy: 'restarted',
                expandedReason: 'turn_root'
            })
            expect(rpcCalled).toBe(false)
            expect(store.messages.getAllMessages(session.id).map((m) => m.id)).toEqual([u1.id, a1.id, u2.id, a2.id])
            expect(emitted.filter((e) => e.type === 'messages-invalidated')).toHaveLength(0)
        } finally {
            engine.stop()
        }
    })

    it('deletes a standalone assistant reply without expanding and emits bare messages-invalidated SSE', async () => {
        const { store, engine, app, emitted } = createHarness()
        try {
            const session = engine.getOrCreateSession('dsh-standalone-assistant', {
                path: '/tmp/proj',
                host: 'localhost',
                flavor: 'dsh',
                machineId: 'machine-1',
                dshSessionId: 'dsh-native-2',
                capabilities: { conversationHistory: { deleteMessage: true } }
            }, null, 'default')
            engine.handleSessionAlive({ sid: session.id, time: Date.now(), mode: 'remote' })

            const t0 = Date.now() - 10_000
            const u1 = addInvokedUser(store, session.id, 'hello', 'u1', t0)
            const a1 = store.messages.addMessage(session.id, dshAssistantMsg('world', 'm1'), undefined, null, t0 + 10)

            let capturedReq: DeleteMessagesRpcRequest | null = null
            ;(engine as any).rpcGateway.deleteMessages = async (_sid: string, req: DeleteMessagesRpcRequest): Promise<DeleteMessagesRpcResponse> => {
                capturedReq = req
                return { ok: true, nativeStrategy: 'restarted' }
            }

            const epochBefore = store.messages.getMessageEpoch(session.id)
            const res = await app.request(`/api/sessions/${session.id}/messages/${a1.id}/delete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ mode: 'message' })
            })

            expect(res.status).toBe(200)
            const body = await res.json() as Record<string, unknown>
            expect(body).toEqual({
                ok: true,
                deletedMessageIds: [a1.id],
                deletedCount: 1,
                epoch: epochBefore + 1,
                nativeStrategy: 'restarted'
            })
            expect(body.expandedReason).toBeUndefined()
            expect(capturedReq!.targets).toHaveLength(1)
            expect(capturedReq!.targets[0]!.role).toBe('assistant')
            expect(store.messages.getAllMessages(session.id).map((m) => m.id)).toEqual([u1.id])

            // Bare messages-invalidated event: MUST omit `reason` and `truncateFromLocalId`.
            const invalidations = emitted.filter((e) => e.type === 'messages-invalidated')
            expect(invalidations).toHaveLength(1)
            expect(invalidations[0]).toEqual({
                type: 'messages-invalidated',
                sessionId: session.id,
                namespace: 'default'
            })
            expect('reason' in invalidations[0]!).toBe(false)
        } finally {
            engine.stop()
        }
    })

    it('expands tool_call <-> tool_result pairs with expandedReason=tool_pair for both DSH and Claude', async () => {
        const { store, engine, app } = createHarness()
        try {
            // DSH tool pair
            const dshSession = engine.getOrCreateSession('dsh-tool-pair', {
                path: '/tmp/proj',
                host: 'localhost',
                flavor: 'dsh',
                machineId: 'machine-1',
                dshSessionId: 'dsh-native-tp'
            }, null, 'default')
            engine.handleSessionAlive({ sid: dshSession.id, time: Date.now(), mode: 'remote' })

            const t0 = Date.now() - 10_000
            const u1 = addInvokedUser(store, dshSession.id, 'run ls', 'u1', t0)
            const tc = store.messages.addMessage(dshSession.id, dshToolCall('call-1'), undefined, null, t0 + 10)
            const tr = store.messages.addMessage(dshSession.id, dshToolResult('call-1', 'file.txt'), undefined, null, t0 + 20)
            const finalText = store.messages.addMessage(dshSession.id, dshAssistantMsg('Done!', 'm-final'), undefined, null, t0 + 30)

            ;(engine as any).rpcGateway.deleteMessages = async () => ({ ok: true, nativeStrategy: 'restarted' })

            const dshRes = await app.request(`/api/sessions/${dshSession.id}/messages/${tc.id}/delete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({})
            })
            expect(dshRes.status).toBe(200)
            expect(await dshRes.json()).toMatchObject({
                ok: true,
                deletedMessageIds: [tc.id, tr.id],
                deletedCount: 2,
                expandedReason: 'tool_pair'
            })
            expect(store.messages.getAllMessages(dshSession.id).map((m) => m.id)).toEqual([u1.id, finalText.id])

            // Claude tool_use + tool_result + shared message.id chunk
            const claudeSession = engine.getOrCreateSession('claude-tool-pair', {
                path: '/tmp/proj',
                host: 'localhost',
                flavor: 'claude',
                machineId: 'machine-1',
                claudeSessionId: 'claude-native-tp'
            }, null, 'default')
            // Inactive session routes to machineRpc deleteNativeMessages!
            const cu1 = addInvokedUser(store, claudeSession.id, 'check files', 'cu1', t0)
            const caThink = store.messages.addMessage(claudeSession.id, claudeAssistant('uuid-a1', 'msg_01', [{ type: 'thinking', thinking: 'hmm' }]), undefined, null, t0 + 10)
            const caTool = store.messages.addMessage(claudeSession.id, claudeAssistant('uuid-a2', 'msg_01', [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }]), undefined, null, t0 + 15)
            const ctr = store.messages.addMessage(claudeSession.id, claudeToolResult('uuid-tr1', 'toolu_1', 'a.ts'), undefined, null, t0 + 20)
            const caFinal = store.messages.addMessage(claudeSession.id, claudeAssistant('uuid-a3', 'msg_02', [{ type: 'text', text: 'Found a.ts' }]), undefined, null, t0 + 30)

            let capturedMachineReq: DeleteNativeMessagesRpcRequest | null = null
            ;(engine as any).rpcGateway.deleteNativeMessages = async (_mid: string, req: DeleteNativeMessagesRpcRequest): Promise<DeleteMessagesRpcResponse> => {
                capturedMachineReq = req
                return { ok: true, nativeStrategy: 'on-disk' }
            }

            const claudeRes = await app.request(`/api/sessions/${claudeSession.id}/messages/${ctr.id}/delete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({})
            })
            expect(claudeRes.status).toBe(200)
            expect(await claudeRes.json()).toMatchObject({
                ok: true,
                deletedMessageIds: [caThink.id, caTool.id, ctr.id],
                deletedCount: 3,
                nativeStrategy: 'on-disk',
                expandedReason: 'tool_pair'
            })
            expect(capturedMachineReq!.flavor).toBe('claude')
            expect(capturedMachineReq!.nativeSessionId).toBe('claude-native-tp')
            expect(store.messages.getAllMessages(claudeSession.id).map((m) => m.id)).toEqual([cu1.id, caFinal.id])
        } finally {
            engine.stop()
        }
    })

    it('enforces role_alternation on middle user, allows single delete on trailing & consecutive user', async () => {
        const { store, engine, app } = createHarness()
        try {
            const session = engine.getOrCreateSession('dsh-user-rules', {
                path: '/tmp/proj',
                host: 'localhost',
                flavor: 'dsh',
                machineId: 'machine-1',
                dshSessionId: 'dsh-native-3'
            }, null, 'default')
            ;(engine as any).rpcGateway.deleteNativeMessages = async () => ({ ok: true, nativeStrategy: 'on-disk' })

            const t0 = Date.now() - 10_000
            const u1 = addInvokedUser(store, session.id, 'turn 1', 'u1', t0)
            const a1 = store.messages.addMessage(session.id, dshAssistantMsg('reply 1', 'm1'), undefined, null, t0 + 10)
            const u2 = addInvokedUser(store, session.id, 'turn 2', 'u2', t0 + 20)
            const a2 = store.messages.addMessage(session.id, dshAssistantMsg('reply 2', 'm2'), undefined, null, t0 + 30)
            const u3 = addInvokedUser(store, session.id, 'trailing user', 'u3', t0 + 40)

            // 1. Trailing user message with no assistant after it -> deletes ONLY that single user row.
            const trailRes = await app.request(`/api/sessions/${session.id}/messages/${u3.id}/delete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({})
            })
            expect(trailRes.status).toBe(200)
            const trailBody = await trailRes.json() as Record<string, unknown>
            expect(trailBody.deletedMessageIds).toEqual([u3.id])
            expect(trailBody.expandedReason).toBeUndefined()

            // 2. Middle user preceded by a1 and followed by a2 -> expands with role_alternation.
            const midRes = await app.request(`/api/sessions/${session.id}/messages/${u2.id}/delete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ mode: 'message' })
            })
            expect(midRes.status).toBe(200)
            expect(await midRes.json()).toMatchObject({
                ok: true,
                deletedMessageIds: [u2.id, a2.id],
                deletedCount: 2,
                expandedReason: 'role_alternation'
            })

            // 3. Consecutive user message with no assistant before it: [u1, u_next, a_next]
            // First delete a1 so u1 has no assistant after it, then add u_next + a_next.
            await app.request(`/api/sessions/${session.id}/messages/${a1.id}/delete`, { method: 'POST' })
            const uNext = addInvokedUser(store, session.id, 'consecutive user', 'u-next', t0 + 50)
            const aNext = store.messages.addMessage(session.id, dshAssistantMsg('next reply', 'm-next'), undefined, null, t0 + 60)

            // Deleting uNext alone leaves [u1, aNext] (no leading assistant, no consecutive assistants).
            const consecRes = await app.request(`/api/sessions/${session.id}/messages/${uNext.id}/delete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ mode: 'message' })
            })
            expect(consecRes.status).toBe(200)
            const consecBody = await consecRes.json() as Record<string, unknown>
            expect(consecBody.deletedMessageIds).toEqual([uNext.id])
            expect(consecBody.expandedReason).toBeUndefined()
            expect(store.messages.getAllMessages(session.id).map((m) => m.id)).toEqual([u1.id, aNext.id])
        } finally {
            engine.stop()
        }
    })

    it('returns 409 on epoch_mismatch, 409 on busy active session, and leaves SQLite untouched on native failure', async () => {
        const { store, engine, app, emitted } = createHarness()
        try {
            const session = engine.getOrCreateSession('dsh-guards', {
                path: '/tmp/proj',
                host: 'localhost',
                flavor: 'dsh',
                machineId: 'machine-1',
                dshSessionId: 'dsh-native-4'
            }, null, 'default')
            engine.handleSessionAlive({ sid: session.id, time: Date.now(), mode: 'remote' })

            const t0 = Date.now() - 10_000
            const u1 = addInvokedUser(store, session.id, 'prompt', 'u1', t0)
            const a1 = store.messages.addMessage(session.id, dshAssistantMsg('reply', 'm1'), undefined, null, t0 + 10)
            const currentEpoch = store.messages.getMessageEpoch(session.id)

            // Epoch mismatch -> 409
            const epochRes = await app.request(`/api/sessions/${session.id}/messages/${a1.id}/delete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ expectedEpoch: currentEpoch + 99 })
            })
            expect(epochRes.status).toBe(409)
            expect(await epochRes.json()).toMatchObject({ code: 'epoch_mismatch', currentEpoch })

            // Busy (thinking) active session -> 409
            engine.handleSessionAlive({ sid: session.id, time: Date.now(), mode: 'remote', thinking: true })
            const busyRes = await app.request(`/api/sessions/${session.id}/messages/${a1.id}/delete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({})
            })
            expect(busyRes.status).toBe(409)
            expect(await busyRes.json()).toMatchObject({ code: 'busy' })

            // Back to idle, native failure -> SQLite untouched, no messages-invalidated emitted.
            engine.handleSessionAlive({ sid: session.id, time: Date.now(), mode: 'remote', thinking: false })
            ;(engine as any).rpcGateway.deleteMessages = async (): Promise<DeleteMessagesRpcResponse> => ({
                ok: false,
                code: 'pre_compaction',
                error: 'Cannot delete messages before compaction'
            })

            const failRes = await app.request(`/api/sessions/${session.id}/messages/${a1.id}/delete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({})
            })
            expect(failRes.status).toBe(409)
            expect(await failRes.json()).toMatchObject({ code: 'pre_compaction' })
            expect(store.messages.getAllMessages(session.id).map((m) => m.id)).toEqual([u1.id, a1.id])
            expect(store.messages.getMessageEpoch(session.id)).toBe(currentEpoch)
            expect(emitted.filter((e) => e.type === 'messages-invalidated')).toHaveLength(0)

            // Queued message target -> 409 queued_message (DELETE endpoint stays separate!)
            const queued = store.messages.addMessage(session.id, userMsg('queued msg'), 'queued-local')
            const queuedRes = await app.request(`/api/sessions/${session.id}/messages/${queued.id}/delete`, {
                method: 'POST'
            })
            expect(queuedRes.status).toBe(409)
            // Either busy (Session has queued messages on active session) or queued_message.
            expect(store.messages.getAllMessages(session.id).some((m) => m.id === queued.id)).toBe(true)
        } finally {
            engine.stop()
        }
    })
})
