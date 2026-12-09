import type { Metrics } from "@alto/utils"
import Redis from "ioredis"
import type { Account } from "viem"
import { getAvailableWallets } from "."
import { getRedisKeys } from "../../cli/config/redisKeys"
import type { AltoConfig } from "../../createConfig"
import type { SenderManager } from "../senderManager"

// The pool keeps every address ever registered. Bump this when the executor
// keys are replaced, otherwise instances keep popping the old addresses.
const WALLET_POOL_KEY_VERSION = "v1"

// Registers this instance's wallets. A wallet joins the available set only
// the first time any instance registers it, so an instance that starts while
// wallets are leased does not make them available a second time.
//
// Upgrade from the list-based queue (KEYS[3]): while that list exists, its
// wallets and the ones leased by old instances come back through the list,
// and POP_WALLET_SCRIPT moves them over. They are registered here but not
// made available, or they would be in the pool twice.
//
// KEYS[1] = available set, KEYS[2] = registered set, KEYS[3] = legacy list
// ARGV = wallet addresses
const ADD_WALLETS_SCRIPT = `
local legacy = redis.call('EXISTS', KEYS[3])
local added = {}
for _, wallet in ipairs(ARGV) do
    if redis.call('SADD', KEYS[2], wallet) == 1 and legacy == 0 then
        redis.call('SADD', KEYS[1], wallet)
        table.insert(added, wallet)
    end
end
return added
`

// Takes one available wallet. It first moves every wallet from the legacy
// list into the available set, so wallets that old instances return are not
// stranded. Remove the legacy part once no relay runs the list-based queue.
//
// KEYS[1] = available set, KEYS[2] = legacy list
const POP_WALLET_SCRIPT = `
local wallet = redis.call('RPOP', KEYS[2])
while wallet do
    redis.call('SADD', KEYS[1], wallet)
    wallet = redis.call('RPOP', KEYS[2])
end
return redis.call('SPOP', KEYS[1])
`

// Two Redis sets:
// - available: wallets free to use (pop to acquire, add to release)
// - registered: every wallet ever registered (stops a leased wallet from
//   being added again)
async function createRedisWalletPool({
    redis,
    config,
    entries
}: {
    redis: Redis
    config: AltoConfig
    entries: string[]
}) {
    const { senderManagerQueue: legacyQueueKey, walletPool } =
        getRedisKeys(config)
    const keyPrefix = `${walletPool}:${WALLET_POOL_KEY_VERSION}`
    const availableKey = `${keyPrefix}:available`
    const registeredKey = `${keyPrefix}:registered`

    const addedWallets = (await redis.eval(
        ADD_WALLETS_SCRIPT,
        3,
        availableKey,
        registeredKey,
        legacyQueueKey,
        ...entries
    )) as string[]

    return {
        availableKey,
        addedWallets,
        size: () => redis.scard(availableKey),
        pop: () =>
            redis.eval(
                POP_WALLET_SCRIPT,
                2,
                availableKey,
                legacyQueueKey
            ) as Promise<string | null>,
        push: (entry: string) => redis.sadd(availableKey, entry)
    }
}

// No longer thrown by the Redis sender manager: an address this instance has
// no key for is returned to the pool. Kept for the recovery path in
// ExecutorManager (ADR 0004), which other sender managers may still use.
export class WalletNotFoundError extends Error {
    readonly address: string

    constructor(address: string) {
        super(`wallet not found: ${address}`)
        this.name = "WalletNotFoundError"
        this.address = address
    }
}

const delay = async (delay: number) => {
    await new Promise((resolve) => setTimeout(resolve, delay))
}

export const createRedisSenderManager = async ({
    config,
    metrics,
    redisEndpoint
}: {
    config: AltoConfig
    metrics: Metrics
    redisEndpoint: string
}): Promise<SenderManager> => {
    const wallets = getAvailableWallets(config)
    metrics.walletsTotal.set(wallets.length)
    metrics.walletsAvailable.set(wallets.length)
    const logger = config.getLogger(
        { module: "redis-sender-manager" },
        {
            level: config.executorLogLevel || config.logLevel
        }
    )

    const redis = new Redis(redisEndpoint)
    const walletPool = await createRedisWalletPool({
        redis,
        config,
        entries: wallets.map((w) => w.address)
    })

    // Track active wallets for this instance
    const activeWallets = new Set<Account>()

    logger.info(
        {
            availableKey: walletPool.availableKey,
            addedWallets: walletPool.addedWallets
        },
        "Created redis wallet pool"
    )

    const popWallet = async (): Promise<Account | undefined> => {
        const walletAddress = await walletPool.pop()
        if (!walletAddress) {
            return undefined
        }

        const wallet = wallets.find((w) => w.address === walletAddress)

        // Another instance registered a wallet this instance has no key for
        // (a deploy that changes the executor keys). Return it, so it is not
        // lost from the pool.
        if (!wallet) {
            await walletPool.push(walletAddress)
            logger.warn(
                { executor: walletAddress },
                "popped unknown wallet from pool, returning it"
            )
        }

        return wallet
    }

    return {
        getAllWallets: () => [...wallets],
        getWallet: async () => {
            logger.trace("waiting for wallet ")

            let wallet: Account | undefined

            while (!wallet) {
                wallet = await popWallet()
                // Only back off when the pool is empty or returned an unknown
                // wallet; a successful pop must return immediately, it sits
                // on the bundling critical path.
                if (!wallet) {
                    await delay(100)
                }
            }

            activeWallets.add(wallet)

            logger.trace(
                { executor: wallet.address },
                "got wallet from sender manager"
            )

            // Metrics only; don't hold the bundle for the round-trip, and a
            // failed read isn't worth surfacing (pop on the same connection
            // just succeeded).
            walletPool
                .size()
                .then((len) => {
                    metrics.walletsAvailable.set(len)
                })
                .catch(() => {})

            return wallet
        },
        markWalletProcessed: async (wallet: Account) => {
            if (activeWallets.delete(wallet)) {
                await walletPool.push(wallet.address)
                const len = await walletPool.size()
                metrics.walletsAvailable.set(len)
            } else {
                logger.warn(
                    { executor: wallet.address },
                    "Attempted to mark a wallet as processed that wasn't active"
                )
            }
        },
        getActiveWallets: () => {
            return [...activeWallets]
        }
    }
}
