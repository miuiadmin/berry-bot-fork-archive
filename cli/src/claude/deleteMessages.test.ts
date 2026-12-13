import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readNativeTurns } from './conversationHistory'
import { deleteClaudeMessagesOnDisk, planClaudeJsonlExcision } from './deleteMessages'

const CWD = '/tmp/claude-delete-fixture'

function sha256(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex')
}

function line(entry: Record<string, unknown>): string {
    return JSON.stringify(entry)
}

function userEntry(uuid: string, text: string, parentUuid: string | null = null): string {
    return line({
        type: 'user',
        uuid,
        parentUuid,
        message: { role: 'user', content: [{ type: 'text', text }] }
    })
}

function assistantEntry(
    uuid: string,
    msgId: string,
    blocks: unknown[],
    parentUuid: string
): string {
    return line({
        type: 'assistant',
        uuid,
        parentUuid,
        message: { id: msgId, role: 'assistant', content: blocks }
    })
}

function toolResultEntry(uuid: string, callId: string, content: string, parentUuid: string): string {
    return line({
        type: 'user',
        uuid,
        parentUuid,
        message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: callId, content }]
        }
    })
}

function compactBoundary(uuid: string, logicalParentUuid: string): string {
    return line({
        type: 'system',
        subtype: 'compact_boundary',
        uuid,
        parentUuid: null,
        logicalParentUuid
    })
}

function writeSessionJsonl(lines: string[], sessionId = 'claude-del-1'): { root: string; file: string } {
    const root = mkdtempSync(join(tmpdir(), 'hapi-claude-del-'))
    const projectId = CWD.replace(/[^a-zA-Z0-9]/g, '-')
    const dir = join(root, 'projects', projectId)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${sessionId}.jsonl`)
    writeFileSync(file, lines.join('\n') + '\n')
    return { root, file }
}

async function withConfigDir<T>(root: string, run: () => Promise<T>): Promise<T> {
    const prev = process.env.CLAUDE_CONFIG_DIR
    try {
        process.env.CLAUDE_CONFIG_DIR = root
        return await run()
    } finally {
        if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
        else process.env.CLAUDE_CONFIG_DIR = prev
        rmSync(root, { recursive: true, force: true })
    }
}

describe('Claude JSONL excision (planClaudeJsonlExcision & deleteClaudeMessagesOnDisk)', () => {
    it('deletes a tail assistant reply cleanly and updates the active leaf', async () => {
        const jsonl = [
            userEntry('u1', 'Hello', null),
            assistantEntry('a1', 'msg_1', [{ type: 'text', text: 'Hi there' }], 'u1'),
            userEntry('u2', 'Question 2', 'a1'),
            assistantEntry('a2', 'msg_2', [{ type: 'text', text: 'Answer 2' }], 'u2')
        ]
        const { root, file } = writeSessionJsonl(jsonl, 'sess-tail')

        await withConfigDir(root, async () => {
            const res = await deleteClaudeMessagesOnDisk({
                workingDirectory: CWD,
                sessionId: 'sess-tail',
                request: {
                    mode: 'message',
                    targets: [{ role: 'assistant', messageId: 'hub-a2', nativeUuid: 'a2', turnIndex: 1 }]
                },
                strategy: 'restarted'
            })
            expect(res).toEqual({ ok: true, nativeStrategy: 'restarted' })

            const entries = readFileSync(file, 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
            expect(entries.map((e) => e.uuid)).toEqual(['u1', 'a1', 'u2'])
            expect(readNativeTurns(CWD, 'sess-tail')).toEqual([
                { promptUuid: 'u1', endUuid: 'a1' },
                { promptUuid: 'u2', endUuid: 'u2' }
            ])
            // No lingering temp files
            const dir = join(root, 'projects', CWD.replace(/[^a-zA-Z0-9]/g, '-'))
            expect(readdirSync(dir)).toEqual(['sess-tail.jsonl'])
        })
    })

    it('excises a middle assistant tool_use + tool_result pair (plus shared message.id chunks) and re-links parentUuid', () => {
        const jsonl = [
            userEntry('u1', 'Inspect repo', null),
            assistantEntry('a1-think', 'msg_1', [{ type: 'thinking', thinking: 'Let me run ls' }], 'u1'),
            assistantEntry('a1-tool', 'msg_1', [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { cmd: 'ls' } }], 'a1-think'),
            toolResultEntry('tr1', 'toolu_1', 'README.md', 'a1-tool'),
            assistantEntry('a2', 'msg_2', [{ type: 'text', text: 'Found README.md' }], 'tr1')
        ].join('\n') + '\n'

        const plan = planClaudeJsonlExcision(jsonl, {
            mode: 'message',
            targets: [{ role: 'assistant', messageId: 'hub-tool', toolCallIds: ['toolu_1'], turnIndex: 0 }]
        })
        expect(plan.ok).toBe(true)
        if (!plan.ok) return

        expect(plan.excisedUuids).toEqual(['a1-think', 'a1-tool', 'tr1'])
        const parsed = plan.updatedLines.map((l) => JSON.parse(l))
        expect(parsed.map((e) => e.uuid)).toEqual(['u1', 'a2'])
        // Surviving descendant a2 must now point directly to u1!
        expect(parsed[1].parentUuid).toBe('u1')
    })

    it('excises a full middle turn and preserves chain integrity across turns', async () => {
        const jsonl = [
            userEntry('u1', 'Turn 1', null),
            assistantEntry('a1', 'msg_1', [{ type: 'text', text: 'Reply 1' }], 'u1'),
            userEntry('u2', 'Turn 2', 'a1'),
            assistantEntry('a2', 'msg_2', [{ type: 'text', text: 'Reply 2' }], 'u2'),
            userEntry('u3', 'Turn 3', 'a2'),
            assistantEntry('a3', 'msg_3', [{ type: 'text', text: 'Reply 3' }], 'u3')
        ]
        const { root, file } = writeSessionJsonl(jsonl, 'sess-turn')

        await withConfigDir(root, async () => {
            const res = await deleteClaudeMessagesOnDisk({
                workingDirectory: CWD,
                sessionId: 'sess-turn',
                request: {
                    mode: 'turn',
                    targets: [
                        { role: 'user', messageId: 'hub-u2', turnIndex: 1, textDigest: sha256('Turn 2') },
                        { role: 'assistant', messageId: 'hub-a2', turnIndex: 1, textDigest: sha256('Reply 2') }
                    ]
                },
                strategy: 'on-disk'
            })
            expect(res).toEqual({ ok: true, nativeStrategy: 'on-disk' })

            const entries = readFileSync(file, 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
            expect(entries.map((e) => e.uuid)).toEqual(['u1', 'a1', 'u3', 'a3'])
            // u3 was re-linked directly onto a1!
            expect(entries.find((e) => e.uuid === 'u3').parentUuid).toBe('a1')
            expect(readNativeTurns(CWD, 'sess-turn')).toEqual([
                { promptUuid: 'u1', endUuid: 'a1' },
                { promptUuid: 'u3', endUuid: 'a3' }
            ])
        })
    })

    it('refuses pre-compaction deletes at or before compact_boundary while allowing post-compaction deletes', async () => {
        const jsonl = [
            userEntry('u1', 'Pre-compaction prompt', null),
            assistantEntry('a1', 'msg_1', [{ type: 'text', text: 'Pre-compaction reply' }], 'u1'),
            compactBoundary('cb-1', 'a1'),
            userEntry('u2', 'Post-compaction prompt', 'cb-1'),
            assistantEntry('a2', 'msg_2', [{ type: 'text', text: 'Post-compaction reply' }], 'u2')
        ]
        const { root, file } = writeSessionJsonl(jsonl, 'sess-compact')

        await withConfigDir(root, async () => {
            const beforeRaw = readFileSync(file, 'utf-8')
            const refused = await deleteClaudeMessagesOnDisk({
                workingDirectory: CWD,
                sessionId: 'sess-compact',
                request: {
                    mode: 'message',
                    targets: [{ role: 'assistant', messageId: 'hub-a1', nativeUuid: 'a1', turnIndex: 0 }]
                }
            })
            expect(refused).toMatchObject({ ok: false, code: 'pre_compaction' })
            // File untouched on refusal
            expect(readFileSync(file, 'utf-8')).toBe(beforeRaw)

            // Post-compaction delete succeeds
            const allowed = await deleteClaudeMessagesOnDisk({
                workingDirectory: CWD,
                sessionId: 'sess-compact',
                request: {
                    mode: 'message',
                    targets: [{ role: 'assistant', messageId: 'hub-a2', nativeUuid: 'a2', turnIndex: 1 }]
                }
            })
            expect(allowed).toEqual({ ok: true, nativeStrategy: 'on-disk' })
            const entries = readFileSync(file, 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
            expect(entries.map((e) => e.uuid)).toEqual(['u1', 'a1', 'cb-1', 'u2'])
        })
    })

    it('refuses role-alternation violations (deleting middle user without its assistant)', () => {
        const jsonl = [
            userEntry('u1', 'Turn 1', null),
            assistantEntry('a1', 'msg_1', [{ type: 'text', text: 'Reply 1' }], 'u1'),
            userEntry('u2', 'Turn 2', 'a1'),
            assistantEntry('a2', 'msg_2', [{ type: 'text', text: 'Reply 2' }], 'u2')
        ].join('\n') + '\n'

        const plan = planClaudeJsonlExcision(jsonl, {
            mode: 'message',
            targets: [{ role: 'user', messageId: 'hub-u2', nativeUuid: 'u2', turnIndex: 1 }]
        })
        expect(plan).toMatchObject({ ok: false, code: 'role_alternation_invalid' })
    })
})
