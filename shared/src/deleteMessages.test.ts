import { describe, expect, it } from 'bun:test'
import {
    DeleteMessageRequestSchema,
    DeleteMessageResponseSchema,
    DeleteMessagesRpcRequestSchema,
    DeleteMessagesRpcResponseSchema,
    DeleteNativeMessagesRpcRequestSchema,
    RPC_METHODS
} from './index'
import { toConversationHistoryCapabilities } from './conversationHistory'
import { MetadataSchema } from './schemas'

describe('delete message shared contract', () => {
    it('defines session-scoped and machine-scoped delete RPC methods', () => {
        expect(RPC_METHODS.DeleteMessages).toBe('delete-messages')
        expect(RPC_METHODS.DeleteNativeMessages).toBe('delete-native-messages')
    })

    it('extends ConversationHistoryCapabilities with optional deleteMessage backward-compatibly', () => {
        const legacy = MetadataSchema.parse({
            path: '/tmp/proj',
            host: 'localhost',
            capabilities: { conversationHistory: { forkCurrent: true } }
        })
        expect(legacy.capabilities?.conversationHistory?.deleteMessage).toBeUndefined()

        const modern = MetadataSchema.parse({
            path: '/tmp/proj',
            host: 'localhost',
            capabilities: { conversationHistory: { forkCurrent: true, deleteMessage: true } }
        })
        expect(modern.capabilities?.conversationHistory?.deleteMessage).toBe(true)

        expect(toConversationHistoryCapabilities({
            forkCurrent: 'supported',
            forkAtMessage: 'unsupported',
            rewindToMessage: 'unsupported',
            deleteMessage: 'supported'
        })).toEqual({ forkCurrent: true, deleteMessage: true })
    })

    it('validates DeleteMessageRequestSchema defaults and options', () => {
        expect(DeleteMessageRequestSchema.parse({})).toEqual({ mode: 'message' })
        expect(DeleteMessageRequestSchema.parse({
            mode: 'turn',
            expectedEpoch: 4,
            dryRun: true
        })).toEqual({
            mode: 'turn',
            expectedEpoch: 4,
            dryRun: true
        })
        expect(DeleteMessageRequestSchema.safeParse({ mode: 'invalid' }).success).toBe(false)
        expect(DeleteMessageRequestSchema.safeParse({ expectedEpoch: -1 }).success).toBe(false)
    })

    it('validates DeleteMessageResponseSchema and RPC schemas', () => {
        const parsed = DeleteMessageResponseSchema.parse({
            ok: true,
            deletedMessageIds: ['m1', 'm2'],
            deletedCount: 2,
            epoch: 5,
            nativeStrategy: 'restarted',
            expandedReason: 'tool_pair'
        })
        expect(parsed.deletedCount).toBe(2)
        expect(parsed.expandedReason).toBe('tool_pair')

        const rpcReq = DeleteMessagesRpcRequestSchema.parse({
            mode: 'message',
            targets: [{ role: 'assistant', messageId: 'm1', turnIndex: 0 }]
        })
        expect(rpcReq.targets).toHaveLength(1)

        const nativeReq = DeleteNativeMessagesRpcRequestSchema.parse({
            flavor: 'dsh',
            nativeSessionId: 'sess-1',
            directory: '/tmp/proj',
            mode: 'turn',
            targets: [{ role: 'user', messageId: 'u1', turnIndex: 0 }]
        })
        expect(nativeReq.flavor).toBe('dsh')

        expect(DeleteMessagesRpcResponseSchema.parse({ ok: true, nativeStrategy: 'on-disk' })).toEqual({
            ok: true,
            nativeStrategy: 'on-disk'
        })
        expect(DeleteMessagesRpcResponseSchema.parse({ ok: false, error: 'pre-compaction', code: 'pre_compaction' })).toEqual({
            ok: false,
            error: 'pre-compaction',
            code: 'pre_compaction'
        })
    })
})
