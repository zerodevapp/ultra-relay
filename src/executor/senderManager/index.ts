import type { Metrics } from "@alto/utils"
import type { Account, Address } from "viem"
import type { AltoConfig } from "../../createConfig"
import { createMemorySenderManager } from "./createMemorySenderManager"
import {
    WalletNotFoundError,
    createRedisSenderManager
} from "./createRedisSenderManager"

export { WalletNotFoundError }

export const getAvailableWallets = (config: AltoConfig) => {
    let availableWallets: Account[] = []

    if (
        config.maxExecutors !== undefined &&
        config.executorPrivateKeys.length > config.maxExecutors
    ) {
        availableWallets = config.executorPrivateKeys.slice(
            0,
            config.maxExecutors
        )
    } else {
        availableWallets = config.executorPrivateKeys
    }

    return availableWallets
}

// Permissioned chains whitelist the executors, so simulations are sent
// from one of them. Paymasters that check tx.origin (ZER-1350) also only
// pass when the simulation runs from an executor.
// Mirrors upstream Alto #817. Unlike upstream we take no version: the fork
// has one key list (see ADR 0006).
export const getEthCallSender = ({
    config
}: { config: AltoConfig }): Address | undefined =>
    config.executorPrivateKeys[0]?.address

export type SenderManager = {
    getAllWallets: () => Account[]
    getWallet: () => Promise<Account>
    lockWallet?: (wallet: Account) => Promise<void>
    markWalletProcessed: (wallet: Account) => Promise<void>
    getActiveWallets: () => Account[]
    // After this call, getWallet hands out no wallet. It resolves when no
    // wallet request is in flight. Await it before the shutdown returns the
    // active wallets.
    stopLeasing?: () => Promise<void>
}

export const getSenderManager = async ({
    config,
    metrics
}: { config: AltoConfig; metrics: Metrics }): Promise<SenderManager> => {
    if (config.enableHorizontalScaling && config.redisEndpoint) {
        return await createRedisSenderManager({
            config,
            metrics,
            redisEndpoint: config.redisEndpoint
        })
    }

    return createMemorySenderManager({ config, metrics })
}
