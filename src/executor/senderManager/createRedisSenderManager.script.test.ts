import { randomUUID } from "node:crypto"
import { Redis } from "ioredis"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AltoConfig } from "../../createConfig"
import { createRedisSenderManager } from "./createRedisSenderManager"

// Contract tests for the two wallet pool scripts against a real Redis.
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
        let legacyQueue: string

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
            legacyQueue = `${prefix}:1:sender-manager`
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

        it("moves wallets over from the list-based queue", async () => {
            // An old instance holds wallet 2; wallet 1 is free in its list.
            await inspect.rpush(legacyQueue, addresses[0])

            const manager = await create()
            expect(await inspect.scard(available)).toBe(0)

            expect((await manager.getWallet()).address).toBe(addresses[0])

            // The old instance finishes and returns wallet 2 to its list.
            await inspect.lpush(legacyQueue, addresses[1])

            expect((await manager.getWallet()).address).toBe(addresses[1])
            expect(await inspect.exists(legacyQueue)).toBe(0)
            expect(await inspect.scard(available)).toBe(0)
        })

        it("never leases a wallet twice, with instances on the old list and the new pool", async () => {
            const held = new Set<string>()
            let leases = 0
            const lease = async (address: string) => {
                expect(held.has(address)).toBe(false)
                held.add(address)
                leases++
                await new Promise((r) => setTimeout(r, Math.random() * 3))
                held.delete(address)
            }

            // The list as an old instance left it: wallet 1 free, wallet 2
            // leased by the old instance.
            await inspect.rpush(legacyQueue, addresses[0])
            let oldRunning = true
            const oldInstance = (async () => {
                await lease(addresses[1])
                await inspect.lpush(legacyQueue, addresses[1])
                while (oldRunning) {
                    const address = await inspect.rpop(legacyQueue)
                    if (address) {
                        await lease(address)
                        await inspect.lpush(legacyQueue, address)
                    }
                    await new Promise((r) => setTimeout(r, 1))
                }
            })()

            const managers = await Promise.all([create(), create(), create()])
            const newInstances = managers.map(async (manager) => {
                for (let i = 0; i < 60; i++) {
                    const wallet = await manager.getWallet()
                    await lease(wallet.address)
                    await manager.markWalletProcessed(wallet)
                }
            })

            await new Promise((r) => setTimeout(r, 50))
            oldRunning = false
            await oldInstance
            await Promise.all(newInstances)

            expect(leases).toBeGreaterThan(180)
            expect(await inspect.exists(legacyQueue)).toBe(0)
            expect((await inspect.smembers(available)).sort()).toEqual(
                addresses
            )
        }, 30_000)
    }
)
