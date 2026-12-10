import { AsyncLocalStorage } from "node:async_hooks"
import { stringify } from "viem"
import { type RpcCacheClass, classifyRpcRead } from "./classify"

export type RpcCacheMode = "off" | "shadow" | "on"

export type RpcCacheResult =
    | "hit_memory"
    | "coalesced"
    | "miss"
    | "bypass"
    | "shadow_match"
    | "shadow_mismatch"
    | "shadow_coalesced"

export type RpcReadCache = {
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

const headProbeStorage = new AsyncLocalStorage<boolean>()

/**
 * Runs `fn` as the chain-head probe: its latest-block reads always reach the
 * upstream and refresh the cache. The block watcher runs under this so a cached
 * block can never hide a new one from it.
 */
export function runAsHeadProbe<T>(fn: () => T): T {
    return headProbeStorage.run(true, fn)
}

/** Leaves the head-probe scope, for work started from a probe callback. */
export function runAsHeadReader<T>(fn: () => T): T {
    return headProbeStorage.run(false, fn)
}

const isHeadProbe = (): boolean => headProbeStorage.getStore() === true

const isEmpty = (value: unknown): boolean =>
    value === null || value === undefined || value === "0x"

// A read joins a running upstream call only this soon after it started (or
// within the latest or fee TTL if longer). Joining a call that has hung blocks
// the caller on it and returns an answer taken before the caller asked.
const MIN_JOIN_WINDOW_MS = 50

export function createRpcReadCache({
    mode,
    latestTtlMs,
    feeTtlMs,
    maxEntries,
    onResult,
    onShadowMismatch,
    now = () => Date.now()
}: {
    mode: RpcCacheMode
    /** Longest a head-scoped answer is reused when no new head is observed. */
    latestTtlMs: number
    /** How long a tip suggestion is reused, across blocks. */
    feeTtlMs: number
    maxEntries: number
    onResult?: (method: string, result: RpcCacheResult) => void
    onShadowMismatch?: (info: { method: string; ageMs: number }) => void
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

    // "head": the answer is the chain head; "stale": it is older than the
    // head; "other": it says nothing about the head.
    const observeHead = (
        method: string,
        value: unknown
    ): "head" | "stale" | "other" => {
        let number: bigint | undefined
        let hash: string | null = null
        if (method === "eth_getBlockByNumber") {
            const block = value as { number?: string; hash?: string } | null
            if (!block?.number) {
                return "other"
            }
            number = BigInt(block.number)
            hash = block.hash ?? null
        } else if (method === "eth_blockNumber" && typeof value === "string") {
            number = BigInt(value)
        }
        if (number === undefined) {
            return "other"
        }
        // A response from a lagging upstream node must not roll the head back
        // or be stored as the latest block.
        if (number < headNumber) {
            return "stale"
        }
        if (number > headNumber || (hash !== null && hash !== headHash)) {
            generation += 1
            headNumber = number
            if (hash !== null) {
                headHash = hash
            }
        }
        return "head"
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
        method: string,
        cacheClass: RpcCacheClass,
        value: unknown,
        // An answer is as old as its request: a slow call does not count as
        // fresh for the whole TTL after it arrives, and a head-scoped answer
        // asked for before a new head was seen belongs to the old head.
        asked: Asked
    ) => {
        if (cacheClass === "inflight" || cacheClass === "never") {
            return
        }
        const observed = observeHead(method, value)
        if (observed === "stale" || isEmpty(value)) {
            return
        }
        if (
            cacheClass === "head" &&
            observed === "other" &&
            asked.generation !== generation
        ) {
            return
        }
        writeMemory(key, {
            value,
            storedAt: asked.at,
            generation,
            cacheClass
        })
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
        if (cacheClass === "head" && running.generation !== generation) {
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
            if (mode === "off") {
                return upstream()
            }
            const cacheClass = classifyRpcRead({ method, params })
            if (cacheClass === "never") {
                record(method, "bypass")
                return upstream()
            }
            const key = `${method}:${stringify(params ?? [])}`
            const storable = cacheClass !== "inflight"
            const asked = askNow()

            // The head probe always reads the upstream, then refreshes the cache.
            if (isHeadProbe() && method === "eth_getBlockByNumber") {
                record(method, "bypass")
                const result = await upstream()
                store(key, method, cacheClass, result, asked)
                return result
            }

            // Shadow always answers from the upstream but changes cache state
            // only where on mode would: a would-be hit or join stores nothing.
            if (mode === "shadow") {
                const entry = storable ? readMemory(key) : undefined
                if (entry) {
                    const ageMs = now() - entry.storedAt
                    const result = await upstream()
                    const matches = stringify(entry.value) === stringify(result)
                    record(method, matches ? "shadow_match" : "shadow_mismatch")
                    if (!matches) {
                        onShadowMismatch?.({ method, ageMs })
                    }
                    return result
                }
                if (joinable(key, cacheClass)) {
                    record(method, "shadow_coalesced")
                    return upstream()
                }
            }

            if (storable) {
                const entry = readMemory(key)
                if (entry) {
                    record(method, "hit_memory")
                    return entry.value as T
                }
            }

            const running = joinable(key, cacheClass)
            if (running) {
                record(method, "coalesced")
                return running as Promise<T>
            }

            return runShared(key, asked, async () => {
                record(method, "miss")
                const result = await upstream()
                store(key, method, cacheClass, result, asked)
                return result
            })
        }
    }
}
