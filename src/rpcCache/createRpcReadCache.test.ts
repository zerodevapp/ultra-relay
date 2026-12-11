import { describe, expect, it, vi } from "vitest"
import { classifyRpcRead } from "./classify"
import { createRpcReadCache } from "./createRpcReadCache"

const block = (number: number, hash = `0xhash${number}`) => ({
    number: `0x${number.toString(16)}`,
    hash
})

const setup = ({
    mode = "on",
    latestTtlMs = 250,
    maxEntries = 100
}: {
    mode?: "shadow" | "on"
    latestTtlMs?: number
    maxEntries?: number
} = {}) => {
    const clock = { now: 1_000_000 }
    const results: string[] = []
    const cache = createRpcReadCache({
        mode,
        latestTtlMs,
        feeTtlMs: 1000,
        maxEntries,
        onResult: (method, result) => results.push(`${method}:${result}`),
        now: () => clock.now
    })
    return { cache, clock, results }
}

const counter = <T>(values: T[] | (() => T)) => {
    const state = { calls: 0 }
    const upstream = async () => {
        const value =
            typeof values === "function"
                ? values()
                : values[Math.min(state.calls, values.length - 1)]
        state.calls += 1
        return value
    }
    return { state, upstream }
}

const latest = { method: "eth_getBlockByNumber", params: ["latest", false] }
const gasPrice = { method: "eth_gasPrice" }

describe("classifyRpcRead", () => {
    it.each([
        ["eth_sendRawTransaction", ["0x01"]],
        ["eth_sendRawTransactionSync", ["0x01"]],
        ["eth_getTransactionCount", ["0xabc", "latest"]],
        ["eth_getTransactionReceipt", ["0xabc"]],
        ["eth_estimateGas", [{}]],
        ["debug_traceCall", [{}, "latest"]],
        ["eth_unknownMethod", []],
        ["eth_getBlockByNumber", ["pending", false]],
        ["eth_getCode", ["0xabc", "pending"]],
        ["eth_getLogs", [{ fromBlock: "latest", toBlock: "pending" }]],
        ["eth_call", [{ to: "0x1" }, "latest"]],
        ["eth_call", [{ to: "0x1" }]],
        ["eth_call", [{ to: "0x1" }, "0x10"]]
    ])("never shares %s %j", (method, params) => {
        expect(classifyRpcRead({ method, params })).toBe("never")
    })

    it.each([
        ["eth_getBlockByNumber", ["latest", false], "probe"],
        ["eth_maxPriorityFeePerGas", undefined, "fee"],
        ["eth_gasPrice", [], "head"],
        ["eth_blockNumber", [], "probe"],
        ["eth_getCode", ["0xabc", "latest"], "head"],
        ["eth_getBlockByNumber", ["0x10", false], "inflight"],
        ["eth_getBalance", ["0xabc", "latest"], "inflight"],
        ["eth_getLogs", [{}], "inflight"],
        ["eth_chainId", [], "immutable"]
    ])("classifies %s %j as %s", (method, params, expected) => {
        expect(classifyRpcRead({ method, params })).toBe(expected)
    })
})

describe("createRpcReadCache", () => {
    it("reuses head-scoped reads until the ttl passes", async () => {
        const { cache, clock, results } = setup()
        const { state, upstream } = counter(["0x1", "0x2"])
        expect(await cache.request(gasPrice, upstream)).toBe("0x1")
        clock.now += 249
        expect(await cache.request(gasPrice, upstream)).toBe("0x1")
        clock.now += 2
        expect(await cache.request(gasPrice, upstream)).toBe("0x2")
        expect(state.calls).toBe(2)
        expect(results).toEqual([
            "eth_gasPrice:miss",
            "eth_gasPrice:hit_memory",
            "eth_gasPrice:miss"
        ])
    })

    it("expires cached reads when the wall clock moves backwards", async () => {
        vi.useFakeTimers({ toFake: ["Date", "performance"] })
        try {
            const cache = createRpcReadCache({ mode: "on", latestTtlMs: 250 })
            const { state, upstream } = counter(["0x1", "0x2"])
            expect(await cache.request(gasPrice, upstream)).toBe("0x1")

            vi.setSystemTime(Date.now() - 60_000)
            vi.advanceTimersByTime(251)
            expect(await cache.request(gasPrice, upstream)).toBe("0x2")
            expect(state.calls).toBe(2)
        } finally {
            vi.useRealTimers()
        }
    })

    it("shares one upstream call among concurrent identical reads", async () => {
        const { cache, results } = setup()
        let release: (value: unknown) => void = () => {}
        const gate = new Promise((resolve) => {
            release = resolve
        })
        const state = { calls: 0 }
        const upstream = async () => {
            state.calls += 1
            await gate
            return block(7)
        }
        const pending = Array.from({ length: 5 }, () =>
            cache.request(gasPrice, upstream)
        )
        release(undefined)
        expect(await Promise.all(pending)).toEqual(
            Array.from({ length: 5 }, () => block(7))
        )
        expect(state.calls).toBe(1)
        expect(results.filter((r) => r.endsWith(":coalesced"))).toHaveLength(4)
    })

    it("does not join an upstream call that has been running longer than the window", async () => {
        const { cache, clock, results } = setup()
        const releases: ((value: unknown) => void)[] = []
        const state = { calls: 0 }
        const upstream = async () => {
            state.calls += 1
            const answer = block(state.calls)
            await new Promise((resolve) => releases.push(resolve))
            return answer
        }
        const first = cache.request(gasPrice, upstream)
        clock.now += 251
        const late = cache.request(gasPrice, upstream)
        const joiner = cache.request(gasPrice, upstream)
        await Promise.resolve()
        for (const release of releases) {
            release(undefined)
        }
        expect(state.calls).toBe(2)
        expect(await first).toEqual(block(1))
        expect(await late).toEqual(block(2))
        expect(await joiner).toEqual(block(2))
        expect(results.filter((r) => r.endsWith(":coalesced"))).toHaveLength(1)
    })

    it("does not join a fixed-block read that has been running longer than the window", async () => {
        const { cache, clock } = setup()
        const logs = { method: "eth_getLogs", params: [{ fromBlock: "0x1" }] }
        const hung = cache.request(logs, () => new Promise<never>(() => {}))
        clock.now += 251
        const { state, upstream } = counter([["0xlog"]])
        expect(await cache.request(logs, upstream)).toEqual(["0xlog"])
        expect(state.calls).toBe(1)
        void hung
    })

    it("ages an answer from when the upstream was asked, not when it answered", async () => {
        const { cache, clock } = setup()
        const state = { calls: 0 }
        const upstream = async () => {
            state.calls += 1
            clock.now += 200
            return block(7)
        }
        await cache.request(gasPrice, upstream)
        clock.now += 60
        await cache.request(gasPrice, upstream)
        expect(state.calls).toBe(2)
    })

    it("does not replace a fresh answer when an expired request finishes late", async () => {
        const { cache, clock } = setup()
        const releases: ((value: string) => void)[] = []
        const delayed = cache.request(
            gasPrice,
            () => new Promise<string>((resolve) => releases.push(resolve))
        )
        clock.now += 251
        const fresh = counter(["0x2", "0x3"])
        expect(await cache.request(gasPrice, fresh.upstream)).toBe("0x2")
        releases[0]("0x1")
        await delayed
        expect(await cache.request(gasPrice, fresh.upstream)).toBe("0x2")
        expect(fresh.state.calls).toBe(1)
    })

    it("never shares or stores a send", async () => {
        const { cache } = setup()
        const { state, upstream } = counter(() => "0xtxhash")
        const send = {
            method: "eth_sendRawTransaction",
            params: ["0xdeadbeef"]
        }
        await Promise.all([
            cache.request(send, upstream),
            cache.request(send, upstream),
            cache.request(send, upstream)
        ])
        await cache.request(send, upstream)
        expect(state.calls).toBe(4)
    })

    it("never shares an executor nonce read", async () => {
        const { cache } = setup()
        const { state, upstream } = counter(() => "0x5")
        const nonce = {
            method: "eth_getTransactionCount",
            params: ["0xabc", "latest"]
        }
        await Promise.all([
            cache.request(nonce, upstream),
            cache.request(nonce, upstream)
        ])
        expect(state.calls).toBe(2)
    })

    it("always reads the latest block upstream and drops old head-scoped answers", async () => {
        const { cache } = setup({ latestTtlMs: 10_000 })
        const fee = { method: "eth_gasPrice" }
        const fees = counter(["0x1", "0x2"])
        const blocks = counter([block(1), block(2)])

        expect(await cache.request(latest, blocks.upstream)).toEqual(block(1))
        expect(await cache.request(fee, fees.upstream)).toBe("0x1")
        expect(await cache.request(fee, fees.upstream)).toBe("0x1")
        expect(fees.state.calls).toBe(1)

        expect(await cache.request(latest, blocks.upstream)).toEqual(block(2))
        expect(await cache.request(fee, fees.upstream)).toBe("0x2")
        expect(blocks.state.calls).toBe(2)
        expect(fees.state.calls).toBe(2)
    })

    it("does not store a head answer asked for before a new head was seen", async () => {
        const { cache } = setup({ latestTtlMs: 10_000 })
        const fee = { method: "eth_gasPrice" }
        const blockNumber = { method: "eth_blockNumber" }

        let release: (value: unknown) => void = () => {}
        const gate = new Promise((resolve) => {
            release = resolve
        })
        const fees = counter(["0x1", "0x2"])
        const slowFee = cache.request(fee, async () => {
            await gate
            return fees.upstream()
        })
        await cache.request(blockNumber, counter(["0x2"]).upstream)
        release(undefined)
        expect(await slowFee).toBe("0x1")

        expect(await cache.request(fee, fees.upstream)).toBe("0x2")
        expect(fees.state.calls).toBe(2)
    })

    it("does not join a head read that started before a new head was seen", async () => {
        const { cache } = setup({ latestTtlMs: 10_000 })
        const fee = { method: "eth_gasPrice" }
        const blockNumber = { method: "eth_blockNumber" }

        let release: (value: unknown) => void = () => {}
        const gate = new Promise((resolve) => {
            release = resolve
        })
        const slowFee = cache.request(fee, async () => {
            await gate
            return "0x1"
        })
        await cache.request(blockNumber, counter(["0x2"]).upstream)
        const fresh = counter(["0x2"])
        const afterHead = cache.request(fee, fresh.upstream)
        release(undefined)
        expect(await slowFee).toBe("0x1")
        expect(await afterHead).toBe("0x2")
        expect(fresh.state.calls).toBe(1)
    })

    it("reuses the tip suggestion across blocks until its own TTL", async () => {
        const { cache, clock } = setup()
        const tip = { method: "eth_maxPriorityFeePerGas" }
        const tips = counter(["0x1", "0x2"])
        const blocks = counter([block(1), block(2)])

        await cache.request(latest, blocks.upstream)
        expect(await cache.request(tip, tips.upstream)).toBe("0x1")
        await cache.request(latest, blocks.upstream)
        clock.now += 1000
        expect(await cache.request(tip, tips.upstream)).toBe("0x1")
        expect(tips.state.calls).toBe(1)

        clock.now += 1
        expect(await cache.request(tip, tips.upstream)).toBe("0x2")
        expect(tips.state.calls).toBe(2)
    })

    it("does not roll the head back on a response older than the head", async () => {
        const { cache } = setup({ latestTtlMs: 10_000 })
        const fees = counter(["0x1", "0x2"])
        await cache.request(latest, counter([block(5)]).upstream)
        await cache.request(gasPrice, fees.upstream)
        await cache.request(latest, counter([block(4)]).upstream)
        await cache.request(latest, counter([block(5)]).upstream)
        expect(await cache.request(gasPrice, fees.upstream)).toBe("0x1")
        expect(fees.state.calls).toBe(1)
    })

    it("treats a new hash at the same height as a new head", async () => {
        const { cache } = setup({ latestTtlMs: 10_000 })
        const fee = { method: "eth_gasPrice" }
        const fees = counter(["0x1", "0x2"])
        await cache.request(latest, counter([block(5, "0xa")]).upstream)
        await cache.request(fee, fees.upstream)
        await cache.request(latest, counter([block(5, "0xb")]).upstream)
        expect(await cache.request(fee, fees.upstream)).toBe("0x2")
    })

    it("does not store errors", async () => {
        const { cache } = setup()
        const state = { calls: 0 }
        const upstream = async () => {
            state.calls += 1
            if (state.calls === 1) {
                throw new Error("upstream failed")
            }
            return block(1)
        }
        await expect(cache.request(gasPrice, upstream)).rejects.toThrow(
            "upstream failed"
        )
        expect(await cache.request(gasPrice, upstream)).toEqual(block(1))
        expect(state.calls).toBe(2)
    })

    it("does not store empty results", async () => {
        const { cache } = setup()
        const code = {
            method: "eth_getCode",
            params: ["0xabc", "latest"]
        }
        const { state, upstream } = counter(["0x", "0x6001"])
        expect(await cache.request(code, upstream)).toBe("0x")
        expect(await cache.request(code, upstream)).toBe("0x6001")
        expect(state.calls).toBe(2)
    })

    it("keys a read by its full params", async () => {
        const { cache } = setup()
        const call = (address: string) => ({
            method: "eth_getCode",
            params: [address, "latest"]
        })
        const { state, upstream } = counter(() => "0xresult")
        await cache.request(call("0xaa"), upstream)
        await cache.request(call("0xaa"), upstream)
        await cache.request(call("0xbb"), upstream)
        expect(state.calls).toBe(2)
    })

    it("never shares eth_call", async () => {
        const { cache } = setup()
        const call = {
            method: "eth_call",
            params: [{ to: "0x1", data: "0xaa" }, "latest"]
        }
        const { state, upstream } = counter(() => "0xresult")
        await Promise.all([
            cache.request(call, upstream),
            cache.request(call, upstream)
        ])
        await cache.request(call, upstream)
        expect(state.calls).toBe(3)
    })

    it("bounds the number of entries", async () => {
        const { cache } = setup({ maxEntries: 2, latestTtlMs: 10_000 })
        const call = (address: string) => ({
            method: "eth_getCode",
            params: [address, "latest"]
        })
        const { state, upstream } = counter(() => "0xresult")
        await cache.request(call("0x01"), upstream)
        await cache.request(call("0x02"), upstream)
        await cache.request(call("0x03"), upstream)
        await cache.request(call("0x01"), upstream)
        expect(state.calls).toBe(4)
    })

    describe("shadow mode", () => {
        it("records when a cached read would have hidden an upstream error", async () => {
            const { cache, results } = setup({ mode: "shadow" })
            await cache.request(gasPrice, counter(["0x1"]).upstream)
            const upstreamError = new Error("upstream failed")

            await expect(
                cache.request(gasPrice, async () => {
                    throw upstreamError
                })
            ).rejects.toBe(upstreamError)
            expect(results).toEqual([
                "eth_gasPrice:miss",
                "eth_gasPrice:shadow_mismatch"
            ])
        })

        it("always calls the upstream and reports what a hit would have returned", async () => {
            const { cache, results, clock } = setup({
                mode: "shadow"
            })
            const { state, upstream } = counter(["0x1", "0x1", "0x2"])
            await cache.request(gasPrice, upstream)
            await cache.request(gasPrice, upstream)
            clock.now += 100
            const third = await cache.request(gasPrice, upstream)
            expect(third).toBe("0x2")
            expect(state.calls).toBe(3)
            expect(results).toEqual([
                "eth_gasPrice:miss",
                "eth_gasPrice:shadow_match",
                "eth_gasPrice:shadow_mismatch"
            ])
        })

        it("counts the same hits and misses as on mode for the same traffic", async () => {
            const run = async (mode: "shadow" | "on") => {
                const { cache, clock, results } = setup({
                    mode,
                    latestTtlMs: 200
                })
                const fee = { method: "eth_gasPrice" }
                const { upstream } = counter(() => "0x1")
                for (let i = 0; i < 4; i++) {
                    await cache.request(fee, upstream)
                    clock.now += 150
                }
                return results.map((r) =>
                    r
                        .replace("shadow_match", "hit")
                        .replace("hit_memory", "hit")
                )
            }
            expect(await run("shadow")).toEqual(await run("on"))
        })

        it("counts a would-be join as coalesced without moving the join window", async () => {
            const { cache, clock, results } = setup({ mode: "shadow" })
            const logs = {
                method: "eth_getLogs",
                params: [{ fromBlock: "0x1" }]
            }
            const hung = () => new Promise<never>(() => {})
            void cache.request(logs, hung)
            clock.now += 200
            void cache.request(logs, hung)
            clock.now += 100
            void cache.request(logs, hung)
            await Promise.resolve()
            expect(results).toEqual([
                "eth_getLogs:miss",
                "eth_getLogs:shadow_coalesced",
                "eth_getLogs:miss"
            ])
        })
    })
})
