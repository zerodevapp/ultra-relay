import type { Metrics } from "@alto/utils"
import Redis from "ioredis"
import type { Account } from "viem"
import { getAvailableWallets } from "."
import { getRedisKeys } from "../../cli/config/redisKeys"
import type { AltoConfig } from "../../createConfig"
import type { SenderManager } from "../senderManager"

// The pool keeps every address ever registered. Bump this when the executor
// keys are replaced, otherwise instances keep popping the old addresses. Bump
// it only with every instance of the chain stopped: instances on different
// versions use different pools.
const WALLET_POOL_KEY_VERSION = "v1"

// Registers this instance's wallets. A wallet joins the available set only
// the first time any instance registers it, so an instance that starts while
// wallets are leased does not make them available a second time.
//
// KEYS[1] = available set, KEYS[2] = registered set
// ARGV = wallet addresses
const ADD_WALLETS_SCRIPT = `
local added = {}
for _, wallet in ipairs(ARGV) do
    if redis.call('SADD', KEYS[2], wallet) == 1 then
        redis.call('SADD', KEYS[1], wallet)
        table.insert(added, wallet)
    end
end
return added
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
    const { walletPool } = getRedisKeys(config)
    const keyPrefix = `${walletPool}:${WALLET_POOL_KEY_VERSION}`
    const availableKey = `${keyPrefix}:available`
    const registeredKey = `${keyPrefix}:registered`

    const addedWallets = (await redis.eval(
        ADD_WALLETS_SCRIPT,
        2,
        availableKey,
        registeredKey,
        ...entries
    )) as string[]

    return {
        availableKey,
        addedWallets,
        size: () => redis.scard(availableKey),
        pop: () => redis.spop(availableKey),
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

    // Set at shutdown. A bundle that waits for a wallet must not take one
    // that the shutdown returns: the process would exit with it, and nothing
    // adds it to the pool again.
    let stopped = false

    // Pops that have reached Redis but have not finished. The shutdown waits
    // for them, so a wallet that a pop took is returned before the exit.
    const popsInFlight = new Set<Promise<unknown>>()

    // The gauge must show the shared pool, not this instance's config.
    walletPool
        .size()
        .then((len) => metrics.walletsAvailable.set(len))
        .catch(() => {})

    logger.info(
        {
            availableKey: walletPool.availableKey,
            addedWallets: walletPool.addedWallets
        },
        "Created redis wallet pool"
    )

    const takeWallet = async (): Promise<Account | undefined> => {
        const walletAddress = await walletPool.pop()
        if (!walletAddress) {
            // An instance that waits on an empty pool gets no other gauge
            // update.
            metrics.walletsAvailable.set(0)
            return undefined
        }

        // The shutdown started while the pop was in flight.
        if (stopped) {
            await walletPool.push(walletAddress)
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
            return undefined
        }

        // Added here, with no await after the stopped check, so the shutdown
        // sees every wallet this instance holds.
        activeWallets.add(wallet)
        return wallet
    }

    const popWallet = (): Promise<Account | undefined> => {
        if (stopped) {
            return Promise.resolve(undefined)
        }
        const pop = takeWallet()
        popsInFlight.add(pop)
        const done = () => popsInFlight.delete(pop)
        pop.then(done, done)
        return pop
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
            // Forget the wallet first, so a second return that overlaps this
            // one does not write to Redis again: another instance can take
            // the wallet between the two writes.
            if (activeWallets.delete(wallet)) {
                try {
                    await walletPool.push(wallet.address)
                } catch (err) {
                    // The wallet stays active, so a later return or the
                    // shutdown can return it.
                    activeWallets.add(wallet)
                    throw err
                }
                // Metrics only. A failed read must not fail the return.
                walletPool
                    .size()
                    .then((len) => metrics.walletsAvailable.set(len))
                    .catch(() => {})
            } else {
                logger.warn(
                    { executor: wallet.address },
                    "Attempted to mark a wallet as processed that wasn't active"
                )
            }
        },
        getActiveWallets: () => {
            return [...activeWallets]
        },
        stopLeasing: async () => {
            stopped = true
            await Promise.allSettled([...popsInFlight])
        }
    }
}
