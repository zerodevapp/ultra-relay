import type { EventManager } from "@alto/handlers"
import type {
    Address,
    BundleResult,
    GasPriceParameters,
    HexData32,
    UserOpInfo,
    UserOperationBundle
} from "@alto/types"
import type { Logger } from "@alto/utils"
import {
    jsonStringifyWithBigint,
    maxBigInt,
    minBigInt,
    roundUpBigInt,
    scaleBigIntByPercent,
    timed
} from "@alto/utils"
import * as sentry from "@sentry/node"
import {
    type Account,
    BaseError,
    ContractFunctionExecutionError,
    FeeCapTooLowError,
    type Hex,
    HttpRequestError,
    InsufficientFundsError,
    IntrinsicGasTooLowError,
    LimitExceededRpcError,
    NonceTooHighError,
    NonceTooLowError,
    RpcRequestError,
    TimeoutError,
    TransactionExecutionError
} from "viem"
import type { SendTransactionErrorType } from "viem"
import type { SignedAuthorizationList } from "viem"
import type { AltoConfig } from "../createConfig"
import { filterOpsAndEstimateGas } from "./filterOpsAndEstimateGas"
import {
    type SentTransaction,
    sendTransactionSync
} from "./sendTransactionSync"
import {
    encodeHandleOpsCalldata,
    getAuthorizationList,
    getUserOpHashes,
    isOversizedBundleError,
    isTransactionUnderpricedError
} from "./utils"

// bor/geth mempool only accepts a replacement transaction (same sender+nonce)
// if it exceeds the pending transaction's gasFeeCap AND gasTipCap by at least
// PriceBump (10% in geth's legacypool, inherited by Polygon bor). We bump by
// 13% to keep rounding headroom so resubmissions are never rejected with
// "replacement transaction underpriced".
const REPLACEMENT_MIN_BUMP_PERCENT = 113n

// HTTP statuses that mean the endpoint could not take the request right now
// (request timeout, rate limit), not that it refused this transaction.
const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 429])

// JSON-RPC codes providers use for rate limiting: 429 (e.g. Alchemy),
// LimitExceededRpcError (-32005) and QuickNode's -32007. viem's own retry
// logic (shouldRetry in utils/buildRequest) treats the same codes as transient.
const RATE_LIMIT_RPC_CODES: ReadonlySet<number> = new Set([
    429,
    LimitExceededRpcError.code,
    -32007
])

// The node that takes the bundle transaction or runs its simulation failed at
// the transport level or rate-limited us: a timeout, no response at all (status
// undefined), a 5xx, an HTTP 408 or 429, or a JSON-RPC rate-limit code. Neither
// spends gas, so counting it toward the resubmit cap would only drop valid
// userOps. Walks the cause chain so it matches a bare error and one wrapped in
// viem's execution errors alike. Any other 4xx is the node or gateway refusing
// this request (for example a 413), so it must count toward the resubmit cap
// and falls through to the normal classification.
const isTransportError = (err: unknown): boolean =>
    err instanceof BaseError &&
    err.walk(
        (e) =>
            e instanceof TimeoutError ||
            (e instanceof HttpRequestError &&
                (e.status === undefined ||
                    e.status >= 500 ||
                    TRANSIENT_HTTP_STATUSES.has(e.status))) ||
            (e instanceof RpcRequestError && RATE_LIMIT_RPC_CODES.has(e.code))
    ) !== null

type HandleOpsTxParams = {
    gas: bigint
    account: Account
    nonce: number
    userOps: UserOpInfo[]
    entryPoint: Address
}

type HandleOpsGasParams =
    | {
          type: "legacy"
          gasPrice: bigint
          maxFeePerGas?: undefined
          maxPriorityFeePerGas?: undefined
      }
    | {
          type: "eip1559"
          maxFeePerGas: bigint
          maxPriorityFeePerGas: bigint
          gasPrice?: undefined
      }
    | {
          type: "eip7702"
          maxFeePerGas: bigint
          maxPriorityFeePerGas: bigint
          gasPrice?: undefined
          authorizationList: SignedAuthorizationList
      }

export class Executor {
    config: AltoConfig
    logger: Logger
    eventManager: EventManager

    constructor({
        config,
        eventManager
    }: {
        config: AltoConfig
        eventManager: EventManager
    }) {
        this.config = config
        this.logger = config.getLogger(
            { module: "executor" },
            {
                level: config.executorLogLevel || config.logLevel
            }
        )
        this.eventManager = eventManager
    }

    getBundleGasPrice({
        bundle,
        networkGasPrice,
        networkBaseFee,
        totalBeneficiaryFees,
        bundleGasUsed
    }: {
        bundle: UserOperationBundle
        networkGasPrice: GasPriceParameters | undefined
        networkBaseFee: bigint
        totalBeneficiaryFees: bigint
        bundleGasUsed: bigint
    }): GasPriceParameters {
        const {
            bundlerInitialCommission,
            resubmitMultiplierCeiling,
            legacyTransactions,
            chainType,
            arbitrumGasBidMultiplier,
            arbitrumPriorityFeePerGas
        } = this.config

        // Arbitrum charges min(maxFee, baseFee + priorityFee). maxFee carries
        // headroom for baseFee moves between estimation and inclusion. The
        // priority fee is a separate, configurable bid (default 0): with
        // priority ordering live the tip is collected, and a tip equal to
        // maxFee made every bundle pay the whole headroom.
        if (chainType === "arbitrum") {
            const resubmitPercent =
                100n + 20n * BigInt(bundle.submissionAttempts)
            const scaledBaseFee = scaleBigIntByPercent(
                networkBaseFee,
                resubmitPercent
            )
            // Scaled with retries too, so a non-zero tip still clears the
            // replacement-price rule on resubmission.
            const priorityFee = scaleBigIntByPercent(
                arbitrumPriorityFeePerGas,
                resubmitPercent
            )

            return {
                maxFeePerGas: maxBigInt(
                    scaledBaseFee * arbitrumGasBidMultiplier,
                    scaledBaseFee + priorityFee
                ),
                maxPriorityFeePerGas: priorityFee
            }
        }

        if (!networkGasPrice) {
            throw new Error("Network gas price is required outside Arbitrum")
        }

        // Increase network gas price for resubmissions to improve tx inclusion
        let [networkMaxFeePerGas, networkMaxPriorityFeePerGas] = [
            networkGasPrice.maxFeePerGas,
            networkGasPrice.maxPriorityFeePerGas
        ]

        if (bundle.submissionAttempts > 0) {
            // Geometric: keeps retry/prev ratio at 1.20; linear `100+20·N`
            // drops below the 1.10 mempool replacement floor at N=7.
            let multiplier = 100n
            for (let i = 0; i < bundle.submissionAttempts; i++) {
                multiplier = (multiplier * 120n) / 100n
            }

            networkMaxFeePerGas = scaleBigIntByPercent(
                networkMaxFeePerGas,
                minBigInt(multiplier, resubmitMultiplierCeiling)
            )
            networkMaxPriorityFeePerGas = scaleBigIntByPercent(
                networkMaxPriorityFeePerGas,
                minBigInt(multiplier, resubmitMultiplierCeiling)
            )
        }

        // The bundler should place a gasBid that is competetive with the network's gasPrice.
        const breakEvenGasPrice = totalBeneficiaryFees / bundleGasUsed

        // Calculate commission: start at bundlerInitialCommission%, then
        // halve the commission with each resubmission attempt
        const currentCommission =
            bundlerInitialCommission / 2n ** BigInt(bundle.submissionAttempts)
        const pricingPercent = 100n - currentCommission

        const bundlingGasPrice = scaleBigIntByPercent(
            breakEvenGasPrice,
            pricingPercent
        )

        if (legacyTransactions) {
            const gasPrice = maxBigInt(bundlingGasPrice, networkMaxFeePerGas)
            return {
                maxFeePerGas: gasPrice,
                maxPriorityFeePerGas: gasPrice
            }
        }

        const effectiveGasPrice = minBigInt(
            networkMaxFeePerGas,
            networkBaseFee + networkMaxPriorityFeePerGas
        )

        if (bundlingGasPrice > effectiveGasPrice) {
            return {
                maxFeePerGas: bundlingGasPrice,
                maxPriorityFeePerGas: bundlingGasPrice
            }
        }

        return {
            maxFeePerGas: networkMaxFeePerGas,
            maxPriorityFeePerGas: networkMaxPriorityFeePerGas
        }
    }

    async sendHandleOpsTransaction({
        txParam,
        gasOpts,
        childLogger,
        submissionAttempts
    }: {
        txParam: HandleOpsTxParams
        gasOpts: HandleOpsGasParams
        childLogger: Logger
        submissionAttempts: number
    }) {
        const {
            executorGasMultiplier,
            sendHandleOpsRetryCount,
            transactionUnderpricedMultiplier,
            walletClients,
            publicClient,
            privateEndpointSubmissionAttempts,
            maxBundlingGasPrice,
            sendTransactionSync: useSyncSubmission
        } = this.config

        // Use private wallet for configured number of attempts if available, then switch to public
        const usePrivateEndpoint =
            walletClients.private &&
            submissionAttempts < privateEndpointSubmissionAttempts
        const walletClient = usePrivateEndpoint
            ? walletClients.private
            : walletClients.public

        const { entryPoint, userOps, account, gas, nonce } = txParam

        const handleOpsCalldata = encodeHandleOpsCalldata({
            userOps: userOps.map(({ userOp }) => userOp),
            beneficiary: account.address
        })

        const request = {
            to: entryPoint,
            data: handleOpsCalldata,
            from: account.address,
            chain: publicClient.chain,
            chainId: publicClient.chain.id,
            gas,
            account,
            nonce,
            ...gasOpts
        }

        request.gas = scaleBigIntByPercent(request.gas, executorGasMultiplier)

        let attempts = 0
        let transactionHash: Hex | undefined
        let receipt: SentTransaction["receipt"]
        const maxAttempts = sendHandleOpsRetryCount

        // Try sending the transaction and updating relevant fields if there is an error.
        while (attempts < maxAttempts) {
            try {
                // Round up gasLimit to nearest multiple
                request.gas = roundUpBigInt({
                    value: request.gas,
                    multiple: this.config.gasLimitRoundingMultiple
                })

                // Enforce the absolute gas ceiling on EVERY send, including
                // after the underpriced / fee-cap retry bumps below (which
                // mutate request.* and would otherwise escalate past the cap).
                if (maxBundlingGasPrice !== undefined) {
                    if (request.maxFeePerGas !== undefined) {
                        request.maxFeePerGas = minBigInt(
                            request.maxFeePerGas,
                            maxBundlingGasPrice
                        )
                    }
                    if (request.maxPriorityFeePerGas !== undefined) {
                        request.maxPriorityFeePerGas = minBigInt(
                            request.maxPriorityFeePerGas,
                            maxBundlingGasPrice
                        )
                    }
                    if (request.gasPrice !== undefined) {
                        request.gasPrice = minBigInt(
                            request.gasPrice,
                            maxBundlingGasPrice
                        )
                    }
                }

                // With `sync`, the span covers the wait for inclusion.
                const sent: SentTransaction = await timed(
                    childLogger,
                    "walletClient.sendTransaction",
                    {
                        attempt: attempts,
                        isPrivate: usePrivateEndpoint,
                        executor: account.address,
                        entryPoint,
                        sync: useSyncSubmission
                    },
                    async () =>
                        useSyncSubmission
                            ? sendTransactionSync({
                                  walletClient,
                                  request,
                                  logger: childLogger
                              })
                            : {
                                  transactionHash:
                                      await walletClient.sendTransaction(
                                          request
                                      )
                              }
                )
                transactionHash = sent.transactionHash
                receipt = sent.receipt

                childLogger.info(
                    {
                        transactionRequest: {
                            maxFeePerGas: request.maxFeePerGas,
                            maxPriorityFeePerGas: request.maxPriorityFeePerGas,
                            nonce: request.nonce
                        },
                        txHash: transactionHash,
                        opHashes: getUserOpHashes(txParam.userOps),
                        isPrivate: usePrivateEndpoint
                    },
                    "submitted bundle transaction"
                )

                break
            } catch (e: unknown) {
                if (e instanceof BaseError) {
                    if (isTransactionUnderpricedError(e)) {
                        this.logger.warn("Transaction underpriced, retrying")

                        request.nonce = await publicClient.getTransactionCount({
                            address: account.address,
                            blockTag: "latest"
                        })

                        if (request.maxFeePerGas) {
                            request.maxFeePerGas = scaleBigIntByPercent(
                                request.maxFeePerGas,
                                transactionUnderpricedMultiplier
                            )
                        }

                        if (request.maxPriorityFeePerGas) {
                            request.maxPriorityFeePerGas = scaleBigIntByPercent(
                                request.maxPriorityFeePerGas,
                                transactionUnderpricedMultiplier
                            )
                        }

                        if (request.gasPrice) {
                            request.gasPrice = scaleBigIntByPercent(
                                request.gasPrice,
                                transactionUnderpricedMultiplier
                            )
                        }
                    }
                }

                if (e instanceof FeeCapTooLowError) {
                    this.logger.warn("max fee < basefee, retrying")

                    if (request.gasPrice) {
                        request.gasPrice = scaleBigIntByPercent(
                            request.gasPrice,
                            125n
                        )
                    }

                    if (request.maxFeePerGas) {
                        request.maxFeePerGas = scaleBigIntByPercent(
                            request.maxFeePerGas,
                            125n
                        )
                    }

                    if (request.maxPriorityFeePerGas) {
                        request.maxPriorityFeePerGas = scaleBigIntByPercent(
                            request.maxPriorityFeePerGas,
                            125n
                        )
                    }
                }

                const error = e as SendTransactionErrorType

                if (error instanceof TransactionExecutionError) {
                    const cause = error.cause

                    if (cause instanceof NonceTooLowError) {
                        this.logger.warn("Nonce too low, retrying")
                        request.nonce = await publicClient.getTransactionCount({
                            address: request.from,
                            blockTag: "latest"
                        })
                    }

                    if (cause instanceof NonceTooHighError) {
                        this.logger.warn("Nonce too high, retrying")
                        request.nonce = await publicClient.getTransactionCount({
                            address: request.from,
                            blockTag: "latest"
                        })
                    }

                    if (cause instanceof IntrinsicGasTooLowError) {
                        this.logger.warn("Intrinsic gas too low, retrying")
                        request.gas = scaleBigIntByPercent(request.gas, 150n)
                    }
                }

                attempts++

                if (attempts === maxAttempts) {
                    throw error
                }
            }
        }

        // needed for TS
        if (!transactionHash) {
            throw new Error("Transaction hash not assigned")
        }

        return { transactionHash: transactionHash as Hex, receipt }
    }

    async bundle({
        executor,
        userOpBundle,
        networkGasPrice,
        networkBaseFee,
        nonce,
        previousTransactionRequest
    }: {
        executor: Account
        userOpBundle: UserOperationBundle
        networkGasPrice: GasPriceParameters | undefined
        networkBaseFee: bigint
        nonce: number
        previousTransactionRequest?: {
            maxFeePerGas: bigint
            maxPriorityFeePerGas: bigint
        }
    }): Promise<BundleResult> {
        const { entryPoint, userOps } = userOpBundle

        let childLogger = this.logger.child({
            submissionAttempts: userOpBundle.submissionAttempts,
            userOperations: getUserOpHashes(userOps),
            entryPoint,
            executor: executor.address
        })

        const filterOpsResult = await filterOpsAndEstimateGas({
            networkBaseFee,
            userOpBundle,
            config: this.config,
            logger: childLogger
        })

        if (filterOpsResult.status === "unhandled_error") {
            childLogger.error(
                "encountered unhandled failure during filterOps simulation"
            )
            // The failure of a larger bundle always counts, because the count
            // makes the mempool retry each userOperation alone. Once it is
            // alone, an outage of our node does not count.
            // diverges from upstream #543: upstream has one reason and rejects
            // every userOperation, see ADR 0006
            const isOutage =
                userOps.length === 1 && isTransportError(filterOpsResult.error)
            return {
                success: false,
                reason: isOutage
                    ? "filterops_transport_error"
                    : "filterops_unhandled_error",
                rejectedUserOps: [],
                recoverableOps: userOps
            }
        }

        if (filterOpsResult.status === "all_ops_rejected") {
            childLogger.warn("all ops failed filterOps simulation")
            return {
                success: false,
                reason: "filterops_failed",
                rejectedUserOps: filterOpsResult.rejectedUserOps,
                recoverableOps: []
            }
        }

        const {
            userOpsToBundle,
            rejectedUserOps,
            bundleGasUsed,
            bundleGasLimit,
            totalBeneficiaryFees
        } = filterOpsResult

        // Update child logger with userOperations being sent for bundling.
        childLogger = this.logger.child({
            submissionAttempts: userOpBundle.submissionAttempts,
            userOperations: getUserOpHashes(userOpsToBundle),
            entryPoint,
            executor: executor.address
        })

        let { maxFeePerGas, maxPriorityFeePerGas } = this.getBundleGasPrice({
            bundle: userOpBundle,
            networkGasPrice,
            networkBaseFee,
            totalBeneficiaryFees,
            bundleGasUsed
        })

        // When replacing a stuck transaction, the new bid must beat the previous
        // transaction's fee caps by >= bor's PriceBump (10%) on BOTH maxFeePerGas
        // and maxPriorityFeePerGas, or the node rejects it with "replacement
        // transaction underpriced". The price above is derived from the
        // fluctuating network price and can dip below the previous bid, so floor
        // it to guarantee a valid replacement.
        if (previousTransactionRequest) {
            maxFeePerGas = maxBigInt(
                maxFeePerGas,
                scaleBigIntByPercent(
                    previousTransactionRequest.maxFeePerGas,
                    REPLACEMENT_MIN_BUMP_PERCENT
                )
            )
            maxPriorityFeePerGas = maxBigInt(
                maxPriorityFeePerGas,
                scaleBigIntByPercent(
                    previousTransactionRequest.maxPriorityFeePerGas,
                    REPLACEMENT_MIN_BUMP_PERCENT
                )
            )
        }

        // Absolute backstop: never bid above the configured ceiling, however
        // many times a bundle has escalated. The replacement floor above
        // compounds unbounded across resubmits, so without this a bundle that
        // never mines (and can't rotate) can escalate to absurd gas prices.
        // Optional; unset = no cap.
        const { maxBundlingGasPrice } = this.config
        if (maxBundlingGasPrice !== undefined) {
            const cappedMaxFeePerGas = minBigInt(
                maxFeePerGas,
                maxBundlingGasPrice
            )
            const cappedMaxPriorityFeePerGas = minBigInt(
                maxPriorityFeePerGas,
                maxBundlingGasPrice
            )
            if (
                cappedMaxFeePerGas !== maxFeePerGas ||
                cappedMaxPriorityFeePerGas !== maxPriorityFeePerGas
            ) {
                childLogger.warn(
                    {
                        maxBundlingGasPrice,
                        requestedMaxFeePerGas: maxFeePerGas,
                        requestedMaxPriorityFeePerGas: maxPriorityFeePerGas
                    },
                    "clamped bundle gas price to max-bundling-gas-price"
                )
            }
            maxFeePerGas = cappedMaxFeePerGas
            maxPriorityFeePerGas = cappedMaxPriorityFeePerGas
        }

        let transactionHash: HexData32
        let receipt: SentTransaction["receipt"]
        try {
            const isLegacyTransaction = this.config.legacyTransactions
            const authorizationList = getAuthorizationList(userOpsToBundle)

            let gasOpts: HandleOpsGasParams
            if (isLegacyTransaction) {
                gasOpts = {
                    type: "legacy",
                    gasPrice: maxFeePerGas
                }
            } else if (authorizationList) {
                gasOpts = {
                    type: "eip7702",
                    maxFeePerGas,
                    maxPriorityFeePerGas,
                    authorizationList
                }
            } else {
                gasOpts = {
                    type: "eip1559",
                    maxFeePerGas,
                    maxPriorityFeePerGas
                }
            }

            const sent = await timed(
                childLogger,
                "sendHandleOpsTransaction",
                {
                    entryPoint,
                    bundleSize: userOpsToBundle.length,
                    submissionAttempts: userOpBundle.submissionAttempts
                },
                () =>
                    this.sendHandleOpsTransaction({
                        txParam: {
                            account: executor,
                            nonce,
                            gas: bundleGasLimit,
                            userOps: userOpsToBundle,
                            entryPoint
                        },
                        childLogger,
                        gasOpts,
                        submissionAttempts: userOpBundle.submissionAttempts
                    })
            )
            transactionHash = sent.transactionHash
            receipt = sent.receipt

            this.eventManager.emitSubmitted({
                userOpHashes: getUserOpHashes(userOpsToBundle),
                transactionHash,
                submissionAttempts: userOpBundle.submissionAttempts,
                bundlerMaxFeePerGas: maxFeePerGas,
                bundlerMaxPriorityFeePerGas: maxPriorityFeePerGas,
                networkMaxFeePerGas: networkGasPrice?.maxFeePerGas,
                networkMaxPriorityFeePerGas:
                    networkGasPrice?.maxPriorityFeePerGas,
                networkBaseFee
            })
        } catch (err: unknown) {
            const { rejectedUserOps, userOpsToBundle } = filterOpsResult

            const sendTransportErrorResult = (e: unknown): BundleResult => {
                childLogger.warn(
                    { err: jsonStringifyWithBigint(e) },
                    "transport error submitting bundle transaction"
                )
                return {
                    success: false,
                    reason: "send_transport_error",
                    rejectedUserOps,
                    recoverableOps: userOpsToBundle
                }
            }

            const isViemExecutionError =
                err instanceof ContractFunctionExecutionError ||
                err instanceof TransactionExecutionError

            // Send endpoint outage: infrastructure failure, never counts toward
            // the resubmit cap (the userOps themselves are fine).
            const transportError = isTransportError(err)

            // Unknown error, return INTERNAL FAILURE.
            if (!isViemExecutionError) {
                if (transportError) {
                    return sendTransportErrorResult(err)
                }

                sentry.captureException(err)
                childLogger.error(
                    { err: JSON.stringify(err) },
                    "unknown error submitting bundle transaction"
                )
                return {
                    success: false,
                    reason: "generic_error",
                    rejectedUserOps,
                    recoverableOps: userOpsToBundle
                }
            }

            // Oversize rejection: the bundle tx exceeds a per-tx node cap. A
            // multi-op bundle is resubmitted so packing reforms it smaller
            // (layer-1 caps now bound it). A lone op can't be split further, so
            // drop it rather than loop forever (the original production bug).
            if (isOversizedBundleError(err)) {
                if (userOpsToBundle.length <= 1) {
                    childLogger.error(
                        {
                            err: jsonStringifyWithBigint(err),
                            bundleSize: userOpsToBundle.length
                        },
                        "dropping userOp that alone exceeds a per-transaction bundle cap"
                    )
                    sentry.captureException(err)
                    return {
                        success: false,
                        reason: "oversized_bundle",
                        rejectedUserOps: [
                            ...rejectedUserOps,
                            ...userOpsToBundle.map((op) => ({
                                ...op,
                                reason: "userOp alone exceeds a per-transaction bundle cap"
                            }))
                        ],
                        recoverableOps: []
                    }
                }

                childLogger.warn(
                    {
                        err: jsonStringifyWithBigint(err),
                        bundleSize: userOpsToBundle.length
                    },
                    "bundle exceeded a per-transaction cap; resubmitting to re-pack smaller"
                )
                return {
                    success: false,
                    reason: "oversized_bundle",
                    rejectedUserOps,
                    recoverableOps: userOpsToBundle
                }
            }

            // Check if executor has insufficient funds
            const isInsufficientFundsError = err.walk(
                (e) => e instanceof InsufficientFundsError
            )
            if (isInsufficientFundsError) {
                childLogger.warn(
                    {
                        executor: executor.address,
                        err: jsonStringifyWithBigint(err)
                    },
                    "executor has insufficient funds"
                )
                return {
                    success: false,
                    reason: "insufficient_funds",
                    rejectedUserOps,
                    recoverableOps: userOpsToBundle
                }
            }

            if (transportError) {
                return sendTransportErrorResult(err)
            }

            childLogger.error(
                {
                    err: jsonStringifyWithBigint(err)
                },
                "error submitting bundle transaction"
            )

            return {
                success: false,
                reason: "generic_error",
                rejectedUserOps,
                recoverableOps: userOpsToBundle
            }
        }

        const userOpsBundled = userOpsToBundle

        const bundleResult: BundleResult = {
            success: true,
            userOpsBundled,
            rejectedUserOps,
            transactionHash,
            receipt,
            transactionRequest: {
                maxFeePerGas,
                maxPriorityFeePerGas,
                nonce
            }
        }

        return bundleResult
    }
}
