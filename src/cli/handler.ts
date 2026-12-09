import { GasPriceManager } from "@alto/handlers"
import {
    createMetrics,
    initDebugLogger,
    initProductionLogger,
    setChainId,
    setNetworkName,
    startEventLoopMonitorIfEnabled,
    startFetchDispatcherHeartbeat
} from "@alto/utils"
import { Registry } from "prom-client"
import {
    type CallParameters,
    type Chain,
    createPublicClient,
    createWalletClient,
    fallback,
    formatEther,
    publicActions
} from "viem"
import * as chains from "viem/chains"
import { type AltoConfig, createConfig } from "../createConfig"
import { syncShouldThrow } from "../executor/sendTransactionSync"
import { getSenderManager } from "../executor/senderManager/index"
import { UtilityWalletMonitor } from "../executor/utilityWalletMonitor"
import type { IOptionsInput } from "./config"
import {
    type RpcRequest,
    customTransport,
    getRpcFetchOptions,
    isValidationCall,
    withValidationFallback
} from "./customTransport"
import { deploySimulationsContract } from "./deploySimulationsContract"
import { parseArgs } from "./parseArgs"
import { setupServer } from "./setupServer"

const preFlightChecks = async (config: AltoConfig): Promise<void> => {
    // Check horizontal scaling configuration
    if (config.enableHorizontalScaling && !config.redisEndpoint) {
        throw new Error(
            "Horizontal scaling is enabled but redis-endpoint is not configured."
        )
    }

    // Check Redis receipt cache configuration
    if (config.enableRedisReceiptCache && !config.redisEndpoint) {
        throw new Error(
            "Redis receipt cache is enabled but redis-endpoint is not configured."
        )
    }

    for (const entrypoint of config.entrypoints) {
        const entryPointCode = await config.publicClient.getCode({
            address: entrypoint
        })
        if (entryPointCode === undefined || entryPointCode === "0x") {
            throw new Error(`entry point ${entrypoint} does not exist`)
        }
    }

    if (config.pimlicoSimulationContract) {
        const address = config.pimlicoSimulationContract
        const code = await config.publicClient.getCode({
            address: address
        })
        if (code === undefined || code === "0x") {
            throw new Error(
                `PimlicoSimulations contract ${address} does not exist`
            )
        }
    }

    if (config.entrypointSimulationContractV7) {
        const address = config.entrypointSimulationContractV7
        const code = await config.publicClient.getCode({
            address
        })
        if (code === undefined || code === "0x") {
            throw new Error(
                `EntryPointSimulationsV7 contract ${address} does not exist`
            )
        }
    }

    // if (config.entrypointSimulationContractV8) {
    //     const simulations = config.entrypointSimulationContractV8
    //     const simulationsCode = await config.publicClient.getCode({
    //         address: simulations
    //     })
    //     if (simulationsCode === undefined || simulationsCode === "0x") {
    //         throw new Error(
    //             `EntryPointSimulationsV8 contract ${simulations} does not exist`
    //         )
    //     }
    // }

    if (config.refillHelperContract) {
        const refillHelper = config.refillHelperContract
        const refillHelperCode = await config.publicClient.getCode({
            address: refillHelper
        })
        if (refillHelperCode === undefined || refillHelperCode === "0x") {
            throw new Error(
                `RefillHelper contract ${refillHelper} does not exist`
            )
        }
    }
}

const getViemChain = ({
    chainId,
    args
}: { chainId: number; args: ReturnType<typeof parseArgs> }) => {
    for (const chain of Object.values(chains)) {
        if (chain.id === chainId) {
            return {
                ...chain,
                rpcUrls: {
                    default: { http: [args.rpcUrl] },
                    public: { http: [args.rpcUrl] }
                }
            }
        }
    }
    return null
}

export async function bundlerHandler(args_: IOptionsInput): Promise<void> {
    const args = parseArgs(args_)
    const logger = args.json
        ? initProductionLogger(args.logLevel)
        : initDebugLogger(args.logLevel)
    setNetworkName(args.networkName)

    // Bundle simulation sends from the first executor key (getEthCallSender).
    // Only a config file with an empty key list can reach this: the CLI flag is
    // required and its comma-separated form needs at least one key.
    if (args.executorPrivateKeys.length === 0) {
        logger.warn(
            "no executor private keys configured: no bundle can be sent, and bundle simulation runs without a sender (tx.origin)"
        )
    }

    // 5-min heartbeat: current + peak "requests awaiting a socket" per origin
    startFetchDispatcherHeartbeat(logger.child({ module: "fetch_dispatcher" }))

    const fetchOptions = getRpcFetchOptions({
        rpcUrl: args.rpcUrl,
        rpcBasicAuthUsername: args.rpcBasicAuthUsername,
        rpcBasicAuthPassword: args.rpcBasicAuthPassword
    })

    const getChainId = async () => {
        const client = createPublicClient({
            transport: customTransport(args.rpcUrl, {
                logger: logger.child(
                    { module: "public_client" },
                    {
                        level: args.publicClientLogLevel || args.logLevel
                    }
                ),
                fetchOptions
            })
        })
        return await client.getChainId()
    }

    const chainId = await getChainId()
    setChainId(chainId)

    // let us assume that the block time is at least 2x the polling interval
    const viemChain = getViemChain({ chainId, args })

    const chain: Chain = viemChain ?? {
        id: chainId,
        name: "chain-name", // isn't important, never used
        nativeCurrency: {
            name: "ETH",
            symbol: "ETH",
            decimals: 18
        },
        rpcUrls: {
            default: { http: [args.rpcUrl] },
            public: { http: [args.rpcUrl] }
        }
    }

    const publicClientLogger = logger.child(
        { module: "public_client" },
        { level: args.publicClientLogLevel || args.logLevel }
    )
    const fallbackUrl = args.validationFallbackRpcUrl
    const usesFallback = !!fallbackUrl && fallbackUrl !== args.rpcUrl
    const matchesValidation = (request: RpcRequest) =>
        isValidationCall(
            request,
            args.entrypoints,
            args.pimlicoSimulationContract
        )
    let publicTransport = customTransport(args.rpcUrl, {
        logger: publicClientLogger,
        fetchOptions,
        boundCallResponse: usesFallback ? matchesValidation : undefined
    })
    if (usesFallback) {
        const secondary = customTransport(fallbackUrl, {
            logger: publicClientLogger,
            fetchOptions: getRpcFetchOptions({ rpcUrl: fallbackUrl }),
            boundCallResponse: matchesValidation,
            redactErrorUrl: true
        })
        const fallbackChainId = await createPublicClient({
            transport: secondary
        })
            .getChainId()
            .catch(() => {
                throw new Error(
                    "Could not verify chain ID for validation fallback RPC"
                )
            })
        if (fallbackChainId !== chainId) {
            throw new Error(
                "Validation fallback RPC returned a different chain ID"
            )
        }
        publicTransport = withValidationFallback(
            publicTransport,
            secondary,
            matchesValidation
        )
    }
    let publicClient = createPublicClient({
        transport: publicTransport,
        pollingInterval: args.blockTime / 4,
        chain
    })

    // Some permissioned chains require a whitelisted address to make deployments.
    // In order for simulations to work, we need to make our eth_call's from a whitelisted address.
    if (args.ethCallSenderAddress) {
        const whitelistedSender = args.ethCallSenderAddress
        publicClient = publicClient
            .extend((client) => ({
                async call(args: CallParameters) {
                    args.account = whitelistedSender
                    return await client.call(args)
                }
            }))
            .extend(publicActions)
    }

    const createWalletTransport = (url: string) =>
        customTransport(url, {
            logger: logger.child(
                { module: "wallet_client" },
                { level: args.walletClientLogLevel || args.logLevel }
            ),
            fetchOptions
        })

    const walletClients = {
        private: args.sendTransactionRpcUrl
            ? createWalletClient({
                  transport: fallback(
                      [
                          createWalletTransport(args.sendTransactionRpcUrl),
                          createWalletTransport(args.rpcUrl)
                      ],
                      {
                          rank: false,
                          shouldThrow: args.sendTransactionSync
                              ? syncShouldThrow
                              : undefined
                      }
                  ),
                  chain
              })
            : undefined,
        public: createWalletClient({
            transport: createWalletTransport(args.rpcUrl),
            chain
        })
    }

    // if flag is set, use utility wallet to deploy the simulations contract
    if (args.deploySimulationsContract) {
        const deployedContracts = await deploySimulationsContract({
            logger,
            args,
            publicClient
        })
        args.entrypointSimulationContractV7 =
            deployedContracts.entrypointSimulationContractV7
        args.entrypointSimulationContractV8 =
            deployedContracts.entrypointSimulationContractV8
        args.pimlicoSimulationContract =
            deployedContracts.pimlicoSimulationContract
        logger.info(
            {
                entrypointSimulationContractV7:
                    deployedContracts.entrypointSimulationContractV7,
                entrypointSimulationContractV8:
                    deployedContracts.entrypointSimulationContractV8,
                pimlicoSimulationContract:
                    deployedContracts.pimlicoSimulationContract
            },
            "Contracts used for simulation"
        )
    }

    const config = createConfig({
        ...args,
        logger,
        publicClient,
        walletClients
    })

    const gasPriceManager = new GasPriceManager(config)

    await gasPriceManager.init()

    const registry = new Registry()
    const metrics = createMetrics(registry)
    startEventLoopMonitorIfEnabled({ config, registry })

    await preFlightChecks(config)

    const senderManager = await getSenderManager({
        config,
        metrics
    })

    const utilityWalletAddress = config.utilityPrivateKey?.address

    if (utilityWalletAddress && config.utilityWalletMonitor) {
        const utilityWalletMonitor = new UtilityWalletMonitor({
            config,
            metrics,
            utilityWalletAddress
        })

        await utilityWalletMonitor.start()
    }

    metrics.executorWalletsMinBalance.set(
        Number.parseFloat(formatEther(config.minExecutorBalance || 0n))
    )

    await setupServer({
        config,
        registry,
        metrics,
        senderManager,
        gasPriceManager
    })
}
