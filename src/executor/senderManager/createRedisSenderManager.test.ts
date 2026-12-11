import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AltoConfig } from "../../createConfig"
import { createRedisSenderManager } from "./createRedisSenderManager"

// Minimal in-memory stand-in for the commands the sender manager uses.
// Hand-rolled (not ioredis-mock) so fake timers can't interfere with command
// completion and so scard can be made to fail on demand. The registration
// script is mirrored here; the Lua itself runs
// against a real Redis in createRedisSenderManager.script.test.ts.
// Wrapped in vi.hoisted because vi.mock factories run before module-level
// statements.
const { sets, calls, state, FakeRedis } = vi.hoisted(() => {
    // Arrays keep insertion order, so "pop" is deterministic in tests.
    const sets = new Map<string, string[]>()
    const calls = { pop: 0, scard: 0, push: 0 }
    const state = {
        failScard: false,
        popGate: undefined as Promise<void> | undefined,
        pushGate: undefined as Promise<void> | undefined,
        failPush: false
    }

    const sadd = (key: string, value: string) => {
        const set = sets.get(key) ?? []
        if (set.includes(value)) return 0
        set.push(value)
        sets.set(key, set)
        return 1
    }

    class FakeRedis {
        scard(key: string) {
            calls.scard++
            if (state.failScard) return Promise.reject(new Error("scard boom"))
            return Promise.resolve(sets.get(key)?.length ?? 0)
        }
        async sadd(key: string, value: string) {
            calls.push++
            await state.pushGate
            if (state.failPush) throw new Error("sadd boom")
            return sadd(key, value)
        }
        async spop(key: string) {
            calls.pop++
            await state.popGate
            return sets.get(key)?.shift() ?? null
        }
        eval(_script: string, _numKeys: number, ...args: string[]) {
            // ADD_WALLETS_SCRIPT
            const [available, registered, ...wallets] = args
            const added: string[] = []
            for (const wallet of wallets) {
                if (sadd(registered, wallet) === 1) {
                    sadd(available, wallet)
                    added.push(wallet)
                }
            }
            return Promise.resolve(added)
        }
    }

    return { sets, calls, state, FakeRedis }
})

vi.mock("ioredis", () => ({ default: FakeRedis, Redis: FakeRedis }))

const redisEndpoint = "redis://fake"
const AVAILABLE = "test:42161:wallet-pool:v1:available"
const REGISTERED = "test:42161:wallet-pool:v1:registered"
const wallets = [
    { address: "0x1111111111111111111111111111111111111111" },
    { address: "0x2222222222222222222222222222222222222222" }
]
const FOREIGN = "0x3333333333333333333333333333333333333333"
const warn = vi.fn()
const logger = { info() {}, warn, error() {}, debug() {}, trace() {} }
const configWith = (keys: { address: string }[]) =>
    ({
        chainId: 42161,
        redisKeyPrefix: "test",
        executorPrivateKeys: keys,
        getLogger: () => logger
    }) as unknown as AltoConfig
const config = configWith(wallets)
const gauge = vi.fn()
const metrics = {
    walletsTotal: { set() {} },
    walletsAvailable: { set: gauge }
} as never

const flush = () => new Promise<void>((r) => queueMicrotask(r))
const create = (cfg = config) =>
    createRedisSenderManager({ config: cfg, metrics, redisEndpoint })

const reset = () => {
    sets.clear()
    calls.pop = 0
    calls.scard = 0
    state.failScard = false
    state.popGate = undefined
    state.pushGate = undefined
    state.failPush = false
    calls.push = 0
    gauge.mockClear()
    warn.mockClear()
}

describe("createRedisSenderManager.getWallet", () => {
    beforeEach(() => {
        reset()
        // Only fake setTimeout: if getWallet awaited delay() on a successful
        // pop, the promise below could never settle and the test would hang.
        vi.useFakeTimers({ toFake: ["setTimeout"] })
    })
    afterEach(() => vi.useRealTimers())

    it("resolves without any timer when a wallet is available", async () => {
        const manager = await create()

        const wallet = await manager.getWallet()

        expect(wallets.map((w) => w.address)).toContain(wallet.address)
        expect(calls.pop).toBe(1)
        expect(vi.getTimerCount()).toBe(0)
    })

    it("backs off 100ms between polls while the pool is empty, then resolves", async () => {
        const manager = await create()
        const first = await manager.getWallet()
        await manager.getWallet()
        calls.pop = 0

        const pending = manager.getWallet()
        await flush()
        expect(calls.pop).toBe(1) // first poll, empty

        await vi.advanceTimersByTimeAsync(99)
        expect(calls.pop).toBe(1) // still sleeping, no busy loop

        await vi.advanceTimersByTimeAsync(1)
        expect(calls.pop).toBe(2) // one retry exactly at 100ms

        await manager.markWalletProcessed(first)
        await vi.advanceTimersByTimeAsync(100)
        const third = await pending
        expect(third.address).toBe(first.address)
    })

    it("still returns the wallet when the metrics size read fails", async () => {
        const manager = await create()
        state.failScard = true
        const unhandled = vi.fn()
        process.on("unhandledRejection", unhandled)

        const wallet = await manager.getWallet()
        await flush()
        await new Promise((r) => setImmediate(r))
        process.off("unhandledRejection", unhandled)

        expect(wallets.map((w) => w.address)).toContain(wallet.address)
        expect(unhandled).not.toHaveBeenCalled()
    })

    it("returns an address it has no key for to the pool, then takes one of its own", async () => {
        const manager = await create()
        // Another instance's wallet, next in line for the pop.
        sets.get(AVAILABLE)?.unshift(FOREIGN)

        const pending = manager.getWallet()
        await flush()
        await flush()
        expect(sets.get(AVAILABLE)).toContain(FOREIGN)
        expect(warn).toHaveBeenCalledTimes(1)

        await vi.advanceTimersByTimeAsync(100)
        const wallet = await pending
        expect(wallet.address).toBe(wallets[0].address)
        expect(sets.get(AVAILABLE)).toEqual([wallets[1].address, FOREIGN])
    })
})

describe("createRedisSenderManager wallet registration", () => {
    beforeEach(reset)

    it("makes every wallet available on the first start", async () => {
        await create()

        expect(sets.get(AVAILABLE)).toEqual(wallets.map((w) => w.address))
        expect(sets.get(REGISTERED)).toEqual(wallets.map((w) => w.address))
    })

    it("adds nothing when an instance starts while every wallet is leased", async () => {
        const first = await create()
        await first.getWallet()
        await first.getWallet()
        expect(sets.get(AVAILABLE)).toEqual([])

        await create()

        expect(sets.get(AVAILABLE)).toEqual([])
    })

    it("adds only the wallet that is new to the pool", async () => {
        const first = await create(configWith([wallets[0]]))
        await first.getWallet()

        await create()

        expect(sets.get(AVAILABLE)).toEqual([wallets[1].address])
    })
})

describe("createRedisSenderManager.stopLeasing", () => {
    beforeEach(() => {
        reset()
        vi.useFakeTimers({ toFake: ["setTimeout"] })
    })
    afterEach(() => vi.useRealTimers())

    it("does not hand a returned wallet to a waiting getWallet", async () => {
        const manager = await create()
        const first = await manager.getWallet()
        await manager.getWallet()
        let resolved = false
        manager.getWallet().then(() => {
            resolved = true
        })
        await flush()

        await manager.stopLeasing?.()
        calls.pop = 0
        for (const wallet of manager.getActiveWallets()) {
            await manager.markWalletProcessed(wallet)
        }
        await vi.advanceTimersByTimeAsync(500)

        expect(resolved).toBe(false)
        expect(calls.pop).toBe(0)
        expect(manager.getActiveWallets()).toEqual([])
        expect(sets.get(AVAILABLE)).toContain(first.address)
        expect(sets.get(AVAILABLE)).toHaveLength(2)
    })

    it("waits for a pop in flight and returns its wallet before it resolves", async () => {
        const manager = await create()
        let open = () => {}
        state.popGate = new Promise<void>((r) => {
            open = r
        })
        manager.getWallet()
        await flush()

        let stopped = false
        const stopping = manager.stopLeasing?.()?.then(() => {
            stopped = true
        })
        await flush()
        // The pop took a wallet in Redis; the shutdown must not go on yet.
        expect(stopped).toBe(false)

        open()
        await stopping
        // No timer ran: the wallet is back when stopLeasing resolves.
        expect(manager.getActiveWallets()).toEqual([])
        expect(sets.get(AVAILABLE)).toHaveLength(2)
    })
})

describe("createRedisSenderManager.markWalletProcessed", () => {
    beforeEach(reset)

    it("keeps the wallet active when the Redis write fails", async () => {
        const manager = await create()
        const wallet = await manager.getWallet()

        state.failPush = true
        await expect(manager.markWalletProcessed(wallet)).rejects.toThrow(
            "sadd boom"
        )
        expect(manager.getActiveWallets()).toEqual([wallet])

        state.failPush = false
        await manager.markWalletProcessed(wallet)
        expect(manager.getActiveWallets()).toEqual([])
        expect(sets.get(AVAILABLE)).toContain(wallet.address)
    })

    it("writes one time when two returns of one wallet overlap", async () => {
        const manager = await create()
        const wallet = await manager.getWallet()
        let open = () => {}
        state.pushGate = new Promise<void>((r) => {
            open = r
        })
        calls.push = 0

        const both = Promise.all([
            manager.markWalletProcessed(wallet),
            manager.markWalletProcessed(wallet)
        ])
        open()
        await both

        expect(calls.push).toBe(1)
    })

    it("does not fail the return when the metrics read fails", async () => {
        const manager = await create()
        const wallet = await manager.getWallet()
        state.failScard = true

        await manager.markWalletProcessed(wallet)
        await flush()

        expect(sets.get(AVAILABLE)).toContain(wallet.address)
    })
})

describe("createRedisSenderManager wallet gauge", () => {
    beforeEach(() => {
        reset()
        vi.useFakeTimers({ toFake: ["setTimeout"] })
    })
    afterEach(() => vi.useRealTimers())

    it("shows 0 while an instance waits on an empty pool", async () => {
        const manager = await create()
        await manager.getWallet()
        await manager.getWallet()
        gauge.mockClear()

        manager.getWallet()
        await flush()

        expect(gauge).toHaveBeenLastCalledWith(0)
    })
})
