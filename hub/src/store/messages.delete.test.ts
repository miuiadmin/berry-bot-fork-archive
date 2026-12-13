import { describe, expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { Store } from './index'

describe('MessageStore.deleteMessagesByIds', () => {
    it('deletes targeted invoked rows, cleans FTS search index, and bumps epoch', () => {
        const store = new Store(':memory:')
        try {
            const session = store.sessions.getOrCreateSession('del-fts', { path: '/tmp' }, null, 'default')
            const u1 = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'alpha unique prompt' } }, 'u1')
            store.messages.markMessagesInvoked(session.id, ['u1'], Date.now())
            const a1 = store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'beta secret reply' } })
            const u2 = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'gamma keep prompt' } }, 'u2')
            store.messages.markMessagesInvoked(session.id, ['u2'], Date.now())
            const a2 = store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'delta keep reply' } })

            expect(store.messages.searchContentInSession('beta', 'default', session.id).matches.map((m) => m.messageId)).toEqual([a1.id])
            expect(store.messages.searchContentInSession('delta', 'default', session.id).matches.map((m) => m.messageId)).toEqual([a2.id])

            const beforeEpoch = store.messages.getMessageEpoch(session.id)
            const result = store.messages.deleteMessagesByIds(session.id, [a1.id])

            expect(result.deleted).toBe(1)
            expect(result.epoch).toBe(beforeEpoch + 1)
            expect(store.messages.getMessageEpoch(session.id)).toBe(beforeEpoch + 1)
            expect(store.messages.getAllMessages(session.id).map((m) => m.id)).toEqual([u1.id, u2.id, a2.id])

            // Deleted message content is purged from FTS; remaining messages stay searchable.
            expect(store.messages.searchContentInSession('beta', 'default', session.id).matches).toEqual([])
            expect(store.messages.searchContent('beta', 'default')).toEqual([])
            expect(store.messages.searchContentInSession('delta', 'default', session.id).matches.map((m) => m.messageId)).toEqual([a2.id])
        } finally {
            store.close()
        }
    })

    it('retires sessions.read_revision when deleting all unread output, and preserves it when unread rows survive', () => {
        const store = new Store(':memory:')
        const db = (store as unknown as { db: Database }).db
        try {
            const session = store.sessions.getOrCreateSession('del-read-rev', { path: '/tmp' }, null, 'default')
            const a1 = store.messages.addMessage(session.id, {
                role: 'agent',
                content: { type: 'codex', data: { type: 'message', message: 'first unread' } }
            })
            const a2 = store.messages.addMessage(session.id, {
                role: 'agent',
                content: { type: 'codex', data: { type: 'message', message: 'second unread' } }
            })

            const readRow = () => db.query('SELECT read_revision, content_revision FROM sessions WHERE id = ?')
                .get(session.id) as { read_revision: number; content_revision: number }

            expect(readRow().content_revision).toBeGreaterThan(readRow().read_revision)

            // Deleting only a2 leaves a1 still unread -> read_revision must NOT retire yet.
            store.messages.deleteMessagesByIds(session.id, [a2.id])
            expect(readRow().read_revision).toBeLessThan(readRow().content_revision)

            // Deleting the last unread row a1 retires read_revision to content_revision.
            store.messages.deleteMessagesByIds(session.id, [a1.id])
            expect(readRow().read_revision).toBe(readRow().content_revision)
        } finally {
            store.close()
        }
    })

    it('refuses uninvoked queued rows and missing/cross-session ids atomically without bumping epoch', () => {
        const store = new Store(':memory:')
        try {
            const s1 = store.sessions.getOrCreateSession('del-guard-1', { path: '/tmp' }, null, 'default')
            const s2 = store.sessions.getOrCreateSession('del-guard-2', { path: '/tmp' }, null, 'default')

            const invoked = store.messages.addMessage(s1.id, { role: 'agent', content: { type: 'text', text: 'invoked' } })
            const queued = store.messages.addMessage(s1.id, { role: 'user', content: { type: 'text', text: 'still queued' } }, 'queued-local')
            const other = store.messages.addMessage(s2.id, { role: 'agent', content: { type: 'text', text: 'other session' } })
            const epochBefore = store.messages.getMessageEpoch(s1.id)

            // Refuses queued row even when paired with an invoked row (rollback all).
            expect(() => store.messages.deleteMessagesByIds(s1.id, [invoked.id, queued.id])).toThrow(/uninvoked queued/i)
            expect(store.messages.getAllMessages(s1.id).map((m) => m.id)).toEqual([invoked.id, queued.id])
            expect(store.messages.getMessageEpoch(s1.id)).toBe(epochBefore)

            // Refuses cross-session id.
            expect(() => store.messages.deleteMessagesByIds(s1.id, [invoked.id, other.id])).toThrow(/not found/i)
            expect(store.messages.getAllMessages(s1.id).map((m) => m.id)).toEqual([invoked.id, queued.id])
            expect(store.messages.getMessageEpoch(s1.id)).toBe(epochBefore)

            // Refuses missing id and empty list.
            expect(() => store.messages.deleteMessagesByIds(s1.id, ['missing-id'])).toThrow(/not found/i)
            expect(() => store.messages.deleteMessagesByIds(s1.id, [])).toThrow(/at least one/i)
            expect(store.messages.getMessageEpoch(s1.id)).toBe(epochBefore)
        } finally {
            store.close()
        }
    })
})
