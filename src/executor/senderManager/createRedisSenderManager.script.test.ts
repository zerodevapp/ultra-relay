import { randomUUID } from "node:crypto"
import { Redis } from "ioredis"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AltoConfig } from "../../createConfig"
import { createRedisSenderManager } from "./createRedisSenderManager"

// Contract tests for the wallet pool against a real Redis.
// REDIS_URL must name a disposable server.

const wallets = [
    { address: "0x1111111111111111111111111111111111111111" },
    { address: "0x2222222222222222222222222222222222222222" }
]
const addresses = wallets.map((w) => w.address)
const logger = { info() {}, warn() {}, error() {}, debug() {}, trace() {} }
const metrics = {
    walletsTotal: { set() {} },
    walletsAvailable: { set() {} }
} as never

describe.skipIf(!process.env.REDIS_URL)(
    "redis wallet pool against a real Redis",
    () => {
        const redisEndpoint = process.env.REDIS_URL as string
        let inspect: Redis
        let prefix: string
        let available: string

        const create = (keys = wallets) =>
            createRedisSenderManager({
                config: {
                    chainId: 1,
                    redisKeyPrefix: prefix,
                    executorPrivateKeys: keys,
                    getLogger: () => logger
                } as unknown as AltoConfig,
                metrics,
                redisEndpoint
            })

        beforeEach(async () => {
            inspect = new Redis(redisEndpoint)
            prefix = `test-wallet-pool-${randomUUID()}`
            available = `${prefix}:1:wallet-pool:v1:available`
        })

        afterEach(async () => {
            const keys = await inspect.keys(`${prefix}:*`)
            if (keys.length > 0) {
                await inspect.del(...keys)
            }
            await inspect.quit()
        })

        it("makes every wallet available on the first start", async () => {
            await create()

            expect((await inspect.smembers(available)).sort()).toEqual(
                addresses
            )
        })

        it("registers each wallet once when instances start together", async () => {
            await Promise.all([create(), create(), create(), create()])

            expect(await inspect.scard(available)).toBe(2)
        })

        it("adds nothing when an instance starts while every wallet is leased", async () => {
            const first = await create()
            const a = await first.getWallet()
            const b = await first.getWallet()

            await create()
            expect(await inspect.scard(available)).toBe(0)

            await first.markWalletProcessed(a)
            await first.markWalletProcessed(b)
            expect((await inspect.smembers(available)).sort()).toEqual(
                addresses
            )
        })

        it("adds only the wallet that is new to the pool", async () => {
            const first = await create([wallets[0]])
            await first.getWallet()

            await create()

            expect(await inspect.smembers(available)).toEqual([addresses[1]])
        })
    }
)
