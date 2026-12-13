import type { DecryptedMessage } from '@/types/api'
import { isQueuedForInvocation } from './messages'
import { estimateStructuredBytes } from './offlineCache'

// The scroll surface consumes a bounded slice. Cold rows are not DOM nodes,
// but still have a cost, especially for chats containing large tool results.
const MAX_BUFFERED_BYTES = 5 * 1024 * 1024
const sizes = new WeakMap<DecryptedMessage, number>()

export function fitsTimelineBudget(rows: DecryptedMessage[], protectedRows: number): boolean {
    // Do not take away a rendered page because of a single large payload.
    if (rows.length <= protectedRows) return true
    let used = 0
    for (const row of rows) {
        let bytes = sizes.get(row)
        if (bytes === undefined) {
            bytes = estimateStructuredBytes(row, MAX_BUFFERED_BYTES + 1)
            sizes.set(row, bytes)
        }
        used += bytes
        if (used > MAX_BUFFERED_BYTES) return false
    }
    return true
}

export type ReadingSlice = { start: number; end: number; rows: DecryptedMessage[] }

export function readingSlice(rows: DecryptedMessage[], firstId: string | null, limit: number): ReadingSlice {
    const start = firstId ? Math.max(0, rows.findIndex(row => row.id === firstId)) : 0
    const end = Math.min(rows.length, start + limit)
    if (!start && end === rows.length) return { start, end, rows }
    // Keep the compose/queue surface live regardless of the reading position.
    const visible = rows.filter((row, index) => (index >= start && index < end)
        || isQueuedForInvocation(row) || row.status === 'sending' || row.status === 'failed'
        || row.deliveryPending === true || row.deliveryState === 'indeterminate')
    return { start, end, rows: visible }
}
