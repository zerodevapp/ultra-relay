import { type HttpTransport, createTransport, stringify } from "viem"
import { type RpcCacheClass, classifyRpcRead } from "./classify"

type RpcCacheResult =
    | "hit_memory"
    | "coalesced"
    | "miss"
    | "bypass"
    | "shadow_match"
    | "shadow_mismatch"
    | "shadow_coalesced"

type RpcReadCache = {
    request: <T>(
        args: { method: string; params?: unknown },
        upstream: () => Promise<T>
    ) => Promise<T>
}

type Entry = {
    value: unknown
    storedAt: number
    generation: number
    cacheClass: RpcCacheClass
}

// When and at which head an upstream call was asked.
type Asked = { at: number; generation: number }

type Running = Asked & { promise: Promise<unknown> }

const isEmpty = (value: unknown): boolean =>
    value === null || value === undefined || value === "0x"

// A read joins a running upstream call only this soon after it started (or
// within the latest or fee TTL if longer). Joining a call that has hung blocks
// the caller on it and returns an answer taken before the caller asked.
const MIN_JOIN_WINDOW_MS = 50

export function createRpcReadCache({
    mode,
    latestTtlMs,
    feeTtlMs = 1000,
    maxEntries = 2048,
    onResult,
    now = () => performance.now()
}: {
    mode: "shadow" | "on"
    /** Longest a head-scoped answer is reused when no new head is observed. */
    latestTtlMs: number
    /** How long a tip suggestion is reused, across blocks. */
    feeTtlMs?: number
    maxEntries?: number
    onResult?: (method: string, result: RpcCacheResult) => void
    now?: () => number
}): RpcReadCache {
    const entries = new Map<string, Entry>()
    const inflight = new Map<string, Running>()
    let generation = 0
    let headHash: string | null = null
    let headNumber = -1n

    const record = (method: string, result: RpcCacheResult) => {
        onResult?.(method, result)
    }

    const observeHead = (value: unknown) => {
        const block =
            typeof value === "string"
                ? { number: value }
                : (value as { number?: string; hash?: string } | null)
        if (
            typeof block?.number !== "string" ||
            !/^0x[0-9a-f]+$/i.test(block.number)
        ) {
            return
        }
        const number = BigInt(block.number)
        const hash = block.hash ?? null
        // A response from a lagging upstream node must not roll the head back
        // or invalidate reads for the current head.
        if (number < headNumber) {
            return
        }
        if (number > headNumber || (hash !== null && hash !== headHash)) {
            generation += 1
            headNumber = number
            headHash = hash
        }
    }

    const isFresh = (entry: Entry): boolean => {
        if (entry.cacheClass === "immutable") {
            return true
        }
        if (entry.cacheClass === "fee") {
            return now() - entry.storedAt <= feeTtlMs
        }
        return (
            entry.generation === generation &&
            now() - entry.storedAt <= latestTtlMs
        )
    }

    const readMemory = (key: string): Entry | undefined => {
        const entry = entries.get(key)
        if (!entry) {
            return undefined
        }
        if (!isFresh(entry)) {
            entries.delete(key)
            return undefined
        }
        // Refresh recency for the LRU bound.
        entries.delete(key)
        entries.set(key, entry)
        return entry
    }

    const writeMemory = (key: string, entry: Entry) => {
        entries.delete(key)
        entries.set(key, entry)
        while (entries.size > maxEntries) {
            const oldest = entries.keys().next().value
            if (oldest === undefined) {
                break
            }
            entries.delete(oldest)
        }
    }

    const store = (
        key: string,
        cacheClass: RpcCacheClass,
        value: unknown,
        // An answer is as old as its request: a slow call does not count as
        // fresh for the whole TTL after it arrives, and a head-scoped answer
        // asked for before a new head was seen belongs to the old head.
        asked: Asked
    ) => {
        if (cacheClass === "inflight" || isEmpty(value)) {
            return
        }
        const entry = {
            value,
            storedAt: asked.at,
            generation: asked.generation,
            cacheClass
        }
        if (isFresh(entry)) {
            writeMemory(key, entry)
        }
    }

    const askNow = (): Asked => ({ at: now(), generation })

    const runShared = <T>(
        key: string,
        asked: Asked,
        fn: () => Promise<T>
    ): Promise<T> => {
        const promise = fn().finally(() => {
            if (inflight.get(key)?.promise === promise) {
                inflight.delete(key)
            }
        })
        inflight.set(key, { ...asked, promise })
        return promise
    }

    const joinable = (
        key: string,
        cacheClass: RpcCacheClass
    ): Promise<unknown> | undefined => {
        const running = inflight.get(key)
        if (!running) {
            return undefined
        }
        if (
            (cacheClass === "head" || cacheClass === "inflight") &&
            running.generation !== generation
        ) {
            return undefined
        }
        const ttlMs = cacheClass === "fee" ? feeTtlMs : latestTtlMs
        const ageMs = now() - running.at
        return ageMs <= Math.max(ttlMs, MIN_JOIN_WINDOW_MS)
            ? running.promise
            : undefined
    }

    return {
        request: async <T>(
            { method, params }: { method: string; params?: unknown },
            upstream: () => Promise<T>
        ): Promise<T> => {
            const cacheClass = classifyRpcRead({ method, params })
            if (cacheClass === "never") {
                record(method, "bypass")
                return upstream()
            }
            // Watchers and timed fee refreshes must always see the upstream head.
            if (cacheClass === "probe") {
                record(method, "bypass")
                const result = await upstream()
                observeHead(result)
                return result
            }

            const key = `${method}:${stringify(params ?? [])}`
            const entry = readMemory(key)

            // Shadow always answers from the upstream but changes cache state
            // only where on mode would: a would-be hit or join stores nothing.
            if (entry && mode === "on") {
                record(method, "hit_memory")
                return entry.value as T
            }
            if (entry) {
                let result: T
                try {
                    result = await upstream()
                } catch (error) {
                    // A cache hit in on mode would have hidden this failure.
                    record(method, "shadow_mismatch")
                    throw error
                }
                const matches = stringify(entry.value) === stringify(result)
                record(method, matches ? "shadow_match" : "shadow_mismatch")
                return result
            }

            const running = joinable(key, cacheClass)
            if (running) {
                record(
                    method,
                    mode === "shadow" ? "shadow_coalesced" : "coalesced"
                )
                return mode === "shadow" ? upstream() : (running as Promise<T>)
            }

            const asked = askNow()
            return runShared(key, asked, async () => {
                record(method, "miss")
                const result = await upstream()
                store(key, cacheClass, result, asked)
                return result
            })
        }
    }
}

export function withRpcReadCache(
    transport: HttpTransport,
    cache: RpcReadCache
): HttpTransport {
    return (options) => {
        const { config, value } = transport(options)
        const request = (args: Parameters<typeof config.request>[0]) =>
            cache.request(args, () => config.request(args))
        return createTransport(
            {
                ...config,
                request: request as typeof config.request
            },
            value
        )
    }
}
