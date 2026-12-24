import {
    ArbitrumL1FeeAbi,
    type RejectedUserOp,
    type UserOpInfo,
    type UserOperation,
    type UserOperation06,
    type UserOperation07,
    type UserOperation08,
    type UserOperation09,
    type UserOperationBundle
} from "@alto/types"
import {
    type Logger,
    getRequiredPrefund,
    maxBigInt,
    minBigInt,
    scaleBigIntByPercent,
    timed,
    toPackedUserOp
} from "@alto/utils"
import * as sentry from "@sentry/node"
import {
    type Address,
    type Hex,
    type StateOverride,
    decodeAbiParameters,
    decodeErrorResult,
    encodeFunctionData,
    getContract
} from "viem"
import { entryPoint07Abi } from "viem/account-abstraction"
import { formatAbiItemWithArgs } from "viem/utils"
import type { AltoConfig } from "../createConfig"
import { getSerializedHandleOpsTx } from "../rpc/estimation/preVerificationGas"
import { pimlicoSimulationsAbi } from "../types/contracts/PimlicoSimulations"
import { getEip7702DelegationOverrides } from "../utils/eip7702"
import { getFilterOpsStateOverride } from "../utils/entryPointOverrides"
import { getEthCallSender } from "./senderManager"
import {
    getBundleGasLimit,
    getCalldataFloorGas,
    getEip7702AuthGas
} from "./utils"

export type FilterOpsResult =
    | {
          status: "success"
          userOpsToBundle: UserOpInfo[]
          rejectedUserOps: RejectedUserOp[]
          bundleGasUsed: bigint
          bundleGasLimit: bigint
          totalBeneficiaryFees: bigint
      }
    | {
          status: "unhandled_error"
          rejectedUserOps: RejectedUserOp[]
      }
    | {
          status: "all_ops_rejected"
          rejectedUserOps: RejectedUserOp[]
      }

// Returns the chain specfic overhead that can't be calculated onchain.
const getChainSpecificOverhead = async ({
    config,
    entryPoint,
    userOps
}: { config: AltoConfig; entryPoint: Address; userOps: UserOperation[] }) => {
    const { publicClient, chainType } = config

    switch (chainType) {
        case "arbitrum": {
            const precompileAddress =
                "0x00000000000000000000000000000000000000C8"

            const serializedTx = getSerializedHandleOpsTx({
                userOps,
                entryPoint,
                chainId: publicClient.chain?.id ?? 10,
                removeZeros: false
            })

            const arbGasPriceOracle = getContract({
                abi: ArbitrumL1FeeAbi,
                address: precompileAddress,
                client: {
                    public: publicClient
                }
            })

            const { result } =
                await arbGasPriceOracle.simulate.gasEstimateL1Component([
                    entryPoint,
                    false,
                    serializedTx
                ])

            const [gasEstimateForL1, ,] = result

            return {
                gasUsed: gasEstimateForL1,
                // scaling by 10% as recommended by docs.
                // https://github.com/OffchainLabs/nitro-contracts/blob/bdb8f8c68b2229fe9309fe9c03b37017abd1a2cd/src/node-interface/NodeInterface.sol#L105
                gasLimit: scaleBigIntByPercent(gasEstimateForL1, 110n)
            }
        }
        default:
            return { gasUsed: 0n, gasLimit: 0n }
    }
}

const getFilterOpsResult = async ({
    config,
    userOpBundle,
    networkBaseFee,
    beneficiary
}: {
    userOpBundle: UserOperationBundle
    config: AltoConfig
    networkBaseFee: bigint
    beneficiary: Address
}): Promise<{
    gasUsed: bigint
    balanceChange: bigint
    rejectedUserOps: readonly {
        userOpHash: Hex
        revertReason: Hex
    }[]
}> => {
    const {
        publicClient,
        pimlicoSimulationContract,
        codeOverrideSupport,
        fixedGasLimitForEstimation
    } = config

    if (!pimlicoSimulationContract) {
        throw new Error("pimlicoSimulationContract not set")
    }

    const { userOps, version, entryPoint } = userOpBundle

    // Get EIP-7702 stateOverrides.
    const eip7702Override: StateOverride | undefined =
        getEip7702DelegationOverrides(userOps.map(({ userOp }) => userOp))

    let simulationOverrides: StateOverride | undefined
    if (codeOverrideSupport) {
        simulationOverrides = getFilterOpsStateOverride({
            version,
            entryPoint,
            baseFeePerGas: networkBaseFee
        })
    }

    // Create promises for parallel execution
    let data: Hex
    switch (version) {
        case "0.9": {
            data = encodeFunctionData({
                abi: pimlicoSimulationsAbi,
                functionName: "filterOps09",
                args: [
                    userOps.map(({ userOp }) =>
                        toPackedUserOp(userOp as UserOperation09)
                    ),
                    beneficiary,
                    entryPoint
                ]
            })
            break
        }
        case "0.8": {
            data = encodeFunctionData({
                abi: pimlicoSimulationsAbi,
                functionName: "filterOps08",
                args: [
                    userOps.map(({ userOp }) =>
                        toPackedUserOp(userOp as UserOperation08)
                    ),
                    beneficiary,
                    entryPoint
                ]
            })
            break
        }
        case "0.7": {
            data = encodeFunctionData({
                abi: pimlicoSimulationsAbi,
                functionName: "filterOps07",
                args: [
                    userOps.map(({ userOp }) =>
                        toPackedUserOp(userOp as UserOperation07)
                    ),
                    beneficiary,
                    entryPoint
                ]
            })
            break
        }
        default: {
            data = encodeFunctionData({
                abi: pimlicoSimulationsAbi,
                functionName: "filterOps06",
                args: [
                    userOps.map(({ userOp }) => userOp) as UserOperation06[],
                    beneficiary,
                    entryPoint
                ]
            })
        }
    }

    const stateOverride = [
        ...(eip7702Override ? eip7702Override : []),
        ...(simulationOverrides ? simulationOverrides : [])
    ]

    const callResult = await publicClient.call({
        // Simulate from an executor, not the zero address (upstream Alto #817)
        account: getEthCallSender({ config }),
        to: pimlicoSimulationContract,
        gas: fixedGasLimitForEstimation,
        data,
        ...(stateOverride.length > 0 ? { stateOverride } : {})
    })

    if (!callResult.data) {
        throw new Error(
            "No data returned from filterOps simulation during eth_call"
        )
    }
    const result = callResult.data

    const filterOpsResult = decodeAbiParameters(
        [
            {
                name: "result",
                type: "tuple",
                components: [
                    { name: "gasUsed", type: "uint256" },
                    { name: "balanceChange", type: "uint256" },
                    {
                        name: "rejectedUserOps",
                        type: "tuple[]",
                        components: [
                            { name: "userOpHash", type: "bytes32" },
                            { name: "revertReason", type: "bytes" }
                        ]
                    }
                ]
            }
        ],
        result
    )

    return filterOpsResult[0]
}

// Attempt to create a handleOps bundle + estimate bundling tx gas.
export async function filterOpsAndEstimateGas({
    userOpBundle,
    config,
    logger,
    networkBaseFee
}: {
    userOpBundle: UserOperationBundle
    config: AltoConfig
    logger: Logger
    networkBaseFee: bigint
}): Promise<FilterOpsResult> {
    const { utilityWalletAddress: beneficiary } = config
    const { userOps, entryPoint } = userOpBundle
    const timingCtx = {
        entryPoint,
        bundleSize: userOps.length,
        submissionAttempts: userOpBundle.submissionAttempts
    }

    try {
        // Create promises for parallel execution
        const filterOpsPromise = timed(logger, "filterOps", timingCtx, () =>
            getFilterOpsResult({
                userOpBundle,
                config,
                networkBaseFee,
                beneficiary
            })
        )

        // Start chain-specific overhead calculation in parallel
        const chainSpecificOverheadPromise = timed(
            logger,
            "chainSpecificOverhead",
            timingCtx,
            () =>
                getChainSpecificOverhead({
                    config,
                    entryPoint,
                    userOps: userOps.map(({ userOp }) => userOp)
                })
        )

        const results = await Promise.all([
            filterOpsPromise,
            chainSpecificOverheadPromise
        ])
        const filterOpsResult = results[0]
        const offChainOverhead = results[1]

        // Keep track of invalid and valid ops
        const rejectedUserOpHashes = filterOpsResult.rejectedUserOps.map(
            ({ userOpHash }) => userOpHash
        )
        const userOpsToBundle = userOps.filter(
            ({ userOpHash }) => !rejectedUserOpHashes.includes(userOpHash)
        )
        const rejectedUserOps = filterOpsResult.rejectedUserOps.map(
            ({ userOpHash, revertReason }, opIndex) => {
                const userOpInfo = userOps.find(
                    (op) => op.userOpHash === userOpHash
                )

                if (!userOpInfo) {
                    logger.error(
                        `UserOp with hash ${userOpHash} not found in bundle`
                    )
                    sentry.captureException(
                        `UserOp with hash ${userOpHash} not found in bundle`
                    )
                    throw new Error(`UserOp with hash ${userOpHash} not found`)
                }

                // Try to decode the revert reason
                let decodedReason: string = revertReason
                try {
                    const errorResult = decodeErrorResult({
                        abi: entryPoint07Abi,
                        data: revertReason
                    })

                    const formattedError = formatAbiItemWithArgs({
                        abiItem: errorResult.abiItem,
                        args: errorResult.args,
                        includeFunctionName: true,
                        includeName: false
                    })

                    decodedReason = formattedError || revertReason
                } catch (_e) {
                    // If decoding fails, keep the raw hex
                    decodedReason = revertReason
                }

                logger.warn(
                    {
                        event: "userOpSimulationFailedInBundle",
                        userOpHash: userOpInfo.userOpHash,
                        sender: userOpInfo.userOp.sender,
                        reason: decodedReason,
                        opIndex: opIndex,
                        bundleSize: userOps.length
                    },
                    `UserOp ${userOpInfo.userOpHash} failed simulation in bundle: ${decodedReason}`
                )

                return {
                    ...userOpInfo,
                    reason: decodedReason
                }
            }
        )

        if (userOpsToBundle.length === 0) {
            return {
                status: "all_ops_rejected",
                rejectedUserOps
            }
        }

        const bundledUserOps = userOpsToBundle.map(({ userOp }) => userOp)
        // An RPC estimate is sent from an executor: paymasters allowlist the
        // executors that bundle, not the utility wallet. Mirrors upstream Alto
        // 2fef849b. It is also the beneficiary in the calldata, so the calldata
        // floor and the gas limit must both use it.
        const executorAddress = getEthCallSender({ config }) ?? beneficiary

        // The simulation fakes the EIP-7702 delegations with a state override,
        // so it misses the gas of the authorizations. Without EIP-2780 we leave
        // them out, so bids on other chains stay as they are.
        // diverges from upstream #543: upstream leaves out both the
        // authorization gas and the calldata floor, so it can bid more than the
        // bundle earns, see ADR 0009
        const authorizationGas = config.supportsEip2780
            ? getEip7702AuthGas({ config, userOps: bundledUserOps })
            : 0n
        const bundleGasUsed =
            maxBigInt(
                filterOpsResult.gasUsed + 21_000n + authorizationGas,
                getCalldataFloorGas({
                    config,
                    userOps: bundledUserOps,
                    beneficiary: executorAddress
                })
            ) +
            // overhead that can't be calculated onchain
            offChainOverhead.gasUsed

        // Find gasLimit needed for this bundle.
        const bundleGasLimit = await timed(
            logger,
            "getBundleGasLimit",
            timingCtx,
            () =>
                getBundleGasLimit({
                    config,
                    userOps: bundledUserOps,
                    entryPoint,
                    executorAddress
                })
        )

        const maxPossibleRefund = userOpsToBundle.reduce(
            (acc, { userOp }) => acc + getRequiredPrefund(userOp),
            0n
        )

        if (filterOpsResult.balanceChange > maxPossibleRefund) {
            // The simulated beneficiary gain exceeds anything the EntryPoint
            // could refund, so the bundle sends it native value directly.
            // Pricing off that would overbid; log it, since it also means a
            // sender is moving funds to the beneficiary wallet.
            logger.warn(
                {
                    balanceChange: filterOpsResult.balanceChange.toString(),
                    maxPossibleRefund: maxPossibleRefund.toString(),
                    userOpHashes: userOpsToBundle.map(
                        ({ userOpHash }) => userOpHash
                    )
                },
                "simulated beneficiary balance change exceeds max possible refund, clamping"
            )
        }

        return {
            status: "success",
            userOpsToBundle,
            rejectedUserOps,
            bundleGasUsed,
            bundleGasLimit: bundleGasLimit + offChainOverhead.gasLimit,
            totalBeneficiaryFees: minBigInt(
                filterOpsResult.balanceChange,
                maxPossibleRefund
            )
        }
    } catch (err) {
        logger.error({ err }, "Encountered unhandled error during filterOps")
        sentry.captureException(err)
        const rejectedUserOps = userOps.map((userOp) => ({
            ...userOp,
            reason: "filterOps simulation error"
        }))
        return {
            status: "unhandled_error",
            rejectedUserOps
        }
    }
}
