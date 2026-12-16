import type { Address, HexData32, UserOpInfo } from "@alto/types"
import { Redis } from "ioredis"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AltoConfig } from "../createConfig"
import { createRedisOutstandingQueue } from "./createRedisOutstandingStore"

vi.mock("ioredis", async () => {
    const ioredisMock = await import("ioredis-mock")
    return { Redis: ioredisMock.default, default: ioredisMock.default }
})

const chainId = 1
const entryPoint = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789" as Address
const redisEndpoint = "redis://127.0.0.1:6379/0"
const config = { chainId } as unknown as AltoConfig

// Mirrors the on-disk key layout in createRedisOutstandingStore.ts so the
// test can reach into the raw Redis state that the store itself writes.
const userOpHashLookupKey = `${chainId}:outstanding:user-op-hash-index:${entryPoint}`

const makeUserOpInfo = ({
    userOpHash,
    nonce = 0n
}: {
    userOpHash: HexData32
    nonce?: bigint
}): UserOpInfo => ({
    userOp: {
        sender: "0x1111111111111111111111111111111111111111",
        nonce,
        initCode: "0x",
        callData: "0x",
        callGasLimit: 100_000n,
        verificationGasLimit: 100_000n,
        preVerificationGas: 100_000n,
        maxPriorityFeePerGas: 1n,
        maxFeePerGas: 1n,
        paymasterAndData: "0x",
        signature: "0x"
    },
    userOpHash,
    addedToMempool: Date.now(),
    submissionAttempts: 0
})

describe("RedisOutstandingQueue.remove", () => {
    const redis = new Redis(redisEndpoint)

    beforeEach(async () => {
        await redis.flushall()
    })

    it("removes a normal record and leaves the sorted set empty", async () => {
        const store = createRedisOutstandingQueue({
            config,
            entryPoint,
            redisEndpoint
        })
        const userOpHash = `0x${"11".repeat(32)}` as HexData32
        const userOpInfo = makeUserOpInfo({ userOpHash })

        await store.add(userOpInfo)

        const pendingOpsKey = await redis.hget(userOpHashLookupKey, userOpHash)
        if (!pendingOpsKey) throw new Error("pendingOpsKey missing")

        const removed = await store.remove(userOpHash)

        expect(removed).toBe(true)
        expect(await redis.zrange(pendingOpsKey, 0, -1)).toEqual([])
        expect(await redis.hexists(userOpHashLookupKey, userOpHash)).toBe(0)
    })

    it("removes the ghost member left when the stored member has an " +
        "extra unknown field the zod schema strips on parse", async () => {
        const store = createRedisOutstandingQueue({
            config,
            entryPoint,
            redisEndpoint
        })
        const userOpHash = `0x${"22".repeat(32)}` as HexData32
        const userOpInfo = makeUserOpInfo({ userOpHash })

        await store.add(userOpInfo)

        const pendingOpsKey = await redis.hget(userOpHashLookupKey, userOpHash)
        if (!pendingOpsKey) throw new Error("pendingOpsKey missing")

        // Simulate a member written by a different build: same logical
        // record, but with an extra field that userOpInfoSchema.safeParse
        // silently drops. Re-serializing the parsed record would then
        // produce different bytes than what is actually stored.
        const [[rawMember, rawScore]] = (
            await redis.zrange(pendingOpsKey, 0, -1, "WITHSCORES")
        ).reduce<[string, string][]>((pairs, value, index, arr) => {
            if (index % 2 === 0) pairs.push([value, arr[index + 1]])
            return pairs
        }, [])

        const variantMember = JSON.stringify({
            ...JSON.parse(rawMember),
            futureField: 1
        })

        await redis.zrem(pendingOpsKey, rawMember)
        await redis.zadd(pendingOpsKey, Number(rawScore), variantMember)

        const removed = await store.remove(userOpHash)

        expect(removed).toBe(true)
        expect(await redis.zrange(pendingOpsKey, 0, -1)).toEqual([])
        expect(await redis.hexists(userOpHashLookupKey, userOpHash)).toBe(0)
    })
})

describe("RedisOutstandingQueue round-trip", () => {
    const redis = new Redis(redisEndpoint)

    beforeEach(async () => {
        await redis.flushall()
    })

    // A resubmitted record carries its submissionAttempts into the outstanding
    // store, and the resubmit limit reads it back after the next pop. Read
    // back with peek(): ioredis-mock's Lua VM has no cjson, so pop()'s script
    // cannot run here. pop() returns the stored member unchanged and parses
    // it with the same deserializeUserOpInfo, so the round-trip is the same.
    it("keeps submissionAttempts through add and read-back", async () => {
        const store = createRedisOutstandingQueue({
            config,
            entryPoint,
            redisEndpoint
        })
        const userOpHash = `0x${"33".repeat(32)}` as HexData32

        await store.add({
            ...makeUserOpInfo({ userOpHash }),
            submissionAttempts: 2
        })
        const readBack = await store.peek()

        expect(readBack?.submissionAttempts).toBe(2)
    })

    it("reads a 0.9 userOp with paymasterSignature and eip7702Auth back unchanged", async () => {
        const entryPoint09 = "0x433709009B8330FDa32311DF1C2AFA402eD8D009"
        const userOpInfo: UserOpInfo = {
            userOp: {
                sender: "0x1111111111111111111111111111111111111111",
                nonce: 0n,
                factory: "0x7702",
                factoryData: null,
                callData: "0x",
                callGasLimit: 100_000n,
                verificationGasLimit: 100_000n,
                preVerificationGas: 100_000n,
                maxPriorityFeePerGas: 1n,
                maxFeePerGas: 1n,
                paymaster: "0x00000000000000000000000000000000000000AA",
                paymasterVerificationGasLimit: 30_000n,
                paymasterPostOpGasLimit: 20_000n,
                paymasterData: "0xdeadbeef",
                paymasterSignature: `0x${"ab".repeat(65)}`,
                signature: "0x",
                eip7702Auth: {
                    address: "0x00000000000000000000000000000000000000cc",
                    chainId: 1,
                    nonce: 3,
                    r: `0x${"11".repeat(32)}`,
                    s: `0x${"22".repeat(32)}`,
                    v: 27n,
                    yParity: 0
                }
            },
            userOpHash: `0x${"44".repeat(32)}`,
            addedToMempool: Date.now(),
            submissionAttempts: 0
        }

        await createRedisOutstandingQueue({
            config,
            entryPoint: entryPoint09,
            redisEndpoint
        }).add(userOpInfo)
        // A fresh queue reads only what Redis stored; the queue keeps no
        // copy in memory.
        const readBack = await createRedisOutstandingQueue({
            config,
            entryPoint: entryPoint09,
            redisEndpoint
        }).peek()

        expect(readBack).toEqual(userOpInfo)
    })
})
