import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { DeleteMessagesRpcRequest, DeleteMessagesRpcResponse } from '@hapi/protocol/schemas'
import { resolveDshAcpCommand } from './dshBackend'
import { planDshSurfaceDelete, type DshEventLike } from './dshSurfaceDelete'

const HELPER_TIMEOUT_MS = 20_000
const MAX_SNAPSHOT_BYTES = 24 * 1024 * 1024

/**
 * Resolve the official `@deepseek-ai/dsh` Node CLI toolchain for durable
 * persistence appends (`ctx.sessionPersistence.open(id, 'write')`).
 */
export function resolveDshDeleteToolchain(): { node: string; bin: string } | null {
    if (typeof Bun === 'undefined' || process.platform === 'win32') return null
    try {
        const { command } = resolveDshAcpCommand()
        const sidecar = process.env.HAPI_DSH_FORK_CLI?.trim()
        if (sidecar && !isAbsolute(sidecar)) return null
        const node = Bun.which('node')
        const dsh = sidecar || Bun.which(command)
        if (!node || !dsh) return null
        const bin = realpathSync(dsh)
        if (basename(bin) !== 'bin.js' || !existsSync(join(dirname(bin), 'profile-boot.js'))) return null
        const manifest = JSON.parse(readFileSync(join(dirname(bin), '..', 'package.json'), 'utf8')) as { name?: string }
        return manifest?.name === '@deepseek-ai/dsh' ? { node, bin } : null
    } catch {
        return null
    }
}

// Node worker embedded in HAPI CLI so it loads DSH's official persistence backend
// and flock write lease under Node (not Bun). Dedicated fds 3/4 keep protocol
// traffic separate from ACP stdio.
const workerSource = String.raw`
import { createReadStream, createWriteStream } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

const [bin, sourceId, cwd] = process.argv.slice(2)
const localRequire = createRequire(bin)
const { runProfile } = await import(pathToFileURL(join(dirname(bin), 'profile-boot.js')).href)
const { loadLayeredEnv } = await import(pathToFileURL(localRequire.resolve('@deepseek-ai/dsh-app-boot')).href)
const commands = createInterface({ input: createReadStream(null, { fd: 3 }), crlfDelay: Infinity })
const command = commands[Symbol.asyncIterator]().next()
const output = createWriteStream(null, { fd: 4 })
const emit = (data) => new Promise((ok, fail) => output.write(JSON.stringify(data) + '\n', error => error ? fail(error) : ok()))
const { ctx, shutdown } = await runProfile({ profile: 'acp', environment: loadLayeredEnv('dsh'), patchFiles: [], args: [] })
let status = 1
let handle = null
try {
    if (!ctx.sessionPersistence) throw new Error('unavailable')
    handle = await ctx.sessionPersistence.open(sourceId, 'write')
    if (handle.header.id !== sourceId || handle.header.origin === 'subagent'
        || !handle.header.cwd || await realpath(handle.header.cwd) !== cwd) {
        throw new Error('unavailable')
    }
    const { events } = await handle.read(0)
    await emit({ type: 'snapshot', events })
    const next = await command
    if (next.done) throw new Error('abandoned')
    const action = JSON.parse(next.value)
    if (action.type === 'stop') {
        status = 0
    } else if (action.type === 'append' && Array.isArray(action.events) && action.events.length > 0) {
        await handle.append(action.events)
        await handle.flush()
        await handle.close()
        handle = null
        await emit({ type: 'done', appended: action.events.length })
        status = 0
    }
} catch (error) {
    try {
        await emit({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    } catch {
        // output closed
    }
} finally {
    if (handle) {
        try { await handle.close() } catch {}
    }
    commands.close()
    await shutdown.shutdown(status)
    process.exit(status)
}
`

async function* readLines(stream: Readable): AsyncGenerator<unknown> {
    let parts: Buffer[] = []
    let size = 0
    for await (const part of stream) {
        let chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
        while (chunk.length) {
            const end = chunk.indexOf(10)
            const piece = end < 0 ? chunk : chunk.subarray(0, end)
            size += piece.byteLength
            if (size > MAX_SNAPSHOT_BYTES) throw new Error('DSH snapshot too large')
            if (piece.length) parts.push(piece)
            if (end < 0) break
            yield JSON.parse(Buffer.concat(parts, size).toString('utf8')) as unknown
            parts = []
            size = 0
            chunk = chunk.subarray(end + 1)
        }
    }
    if (size) throw new Error('Incomplete DSH worker output')
}

function asRecord(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid DSH worker reply')
    return value as Record<string, unknown>
}

export async function runDshNativeDelete(
    params: DeleteMessagesRpcRequest & {
        nativeSessionId: string
        directory: string
    },
    options: { signal?: AbortSignal; strategy?: 'on-disk' | 'restarted' } = {}
): Promise<DeleteMessagesRpcResponse> {
    let dir: string | undefined
    let child: ReturnType<typeof spawn> | undefined
    let exited: Promise<number | null> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let input: Writable | undefined
    let output: Readable | undefined
    let interrupted = false
    const terminate = () => {
        if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    const interrupt = () => {
        interrupted = true
        input?.destroy()
        output?.destroy()
        child?.stdin?.destroy()
        terminate()
    }
    try {
        if (options.signal?.aborted) {
            return { ok: false, code: 'unavailable', error: 'DSH delete request was cancelled' }
        }
        const toolchain = resolveDshDeleteToolchain()
        if (!toolchain) {
            return { ok: false, code: 'unavailable', error: 'Official @deepseek-ai/dsh Node toolchain is not available on this machine' }
        }
        const cwd = await realpath(params.directory)
        dir = await mkdtemp(join(tmpdir(), 'hapi-dsh-delete-'))
        const runner = join(dir, 'worker.mjs')
        await writeFile(runner, workerSource, { mode: 0o600 })
        options.signal?.throwIfAborted()
        options.signal?.addEventListener('abort', interrupt, { once: true })

        let lines: AsyncGenerator<unknown, unknown, undefined> | undefined
        let snapshotEvents: DshEventLike[] | undefined

        // Retry transient writer-lock / credentials-lock startup races cleanly before mutating.
        for (let attempt = 0; attempt < 3; attempt += 1) {
            if (options.signal?.aborted || interrupted) {
                return { ok: false, code: 'unavailable', error: 'DSH delete request was cancelled' }
            }
            child = spawn(toolchain.node, [runner, toolchain.bin, params.nativeSessionId, cwd], {
                cwd,
                stdio: ['pipe', 'ignore', 'ignore', 'pipe', 'pipe']
            })
            exited = new Promise<number | null>((resolve) => {
                child!.once('error', () => resolve(null))
                child!.once('exit', resolve)
            })
            input = child.stdio[3] as Writable
            output = child.stdio[4] as Readable
            timer = setTimeout(interrupt, HELPER_TIMEOUT_MS)
            input.on('error', () => {})
            child.stdin?.on('error', () => {})
            lines = readLines(output)
            try {
                const first = asRecord((await lines.next()).value)
                if (first.type === 'snapshot' && Array.isArray(first.events)) {
                    snapshotEvents = first.events as DshEventLike[]
                    break
                }
                const errMsg = typeof first.message === 'string' ? first.message : 'DSH snapshot unavailable'
                throw new Error(errMsg)
            } catch (error) {
                if (attempt === 2) throw error
                interrupt()
                await exited
                if (timer) clearTimeout(timer)
                child = undefined; exited = undefined; input = undefined; output = undefined; timer = undefined
                interrupted = false
                await new Promise((resolve) => setTimeout(resolve, 400))
            }
        }

        if (!snapshotEvents || !lines || !input) {
            return { ok: false, code: 'unavailable', error: 'Could not read DSH session snapshot' }
        }

        const plan = planDshSurfaceDelete(snapshotEvents, {
            mode: params.mode,
            targets: params.targets,
            totalUserTurns: params.totalUserTurns
        })
        if (!plan.ok) {
            input.end('{"type":"stop"}\n')
            await exited
            return plan
        }

        if (interrupted || options.signal?.aborted) {
            return { ok: false, code: 'unavailable', error: 'DSH delete request was cancelled' }
        }

        input.end(JSON.stringify({ type: 'append', events: plan.replacements }) + '\n')
        const receipt = asRecord((await lines.next()).value)
        if (receipt.type !== 'done') {
            const errMsg = typeof receipt.message === 'string' ? receipt.message : 'DSH persistence append failed'
            await exited
            return { ok: false, code: 'failed', error: errMsg }
        }
        await exited
        return { ok: true, nativeStrategy: options.strategy ?? 'on-disk' }
    } catch (error) {
        return {
            ok: false,
            code: 'failed',
            error: error instanceof Error ? error.message : String(error)
        }
    } finally {
        options.signal?.removeEventListener('abort', interrupt)
        if (timer) clearTimeout(timer)
        interrupt()
        await exited
        if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
}
