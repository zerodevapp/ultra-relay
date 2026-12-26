import {
    type Address,
    type ApiVersion,
    type ReferencedCodeHashes,
    RpcError,
    type UserOperation,
    ValidationErrors,
    sendUserOperationSchema
} from "@alto/types"
import type * as validation from "@alto/types"
import { addLogContext, getAAError, timed } from "@alto/utils"
import { type Hex, size } from "viem"
import { getBundleCaps } from "../../executor/bundleCaps"
import { getLocalBundleGasLimit } from "../../executor/utils"
import {
    dropNullPaymasterSignature,
    getNonceKeyAndSequence,
    getUserOpHash
} from "../../utils/userop"
import { createMethodHandler } from "../createMethodHandler"
import {
    getBasePvgComponent,
    getDynamicPvgComponent,
    getL2PvgComponent,
    getSerializedHandleOpsTx
} from "../estimation/preVerificationGas"
import type { RpcHandler } from "../rpcHandler"

const validatePvg = async (
    apiVersion: ApiVersion,
    rpcHandler: RpcHandler,
    userOp: UserOperation,
    entryPoint: Address,
    boost = false
): Promise<[boolean, string]> => {
    // PVG validation is skipped for v1
    if (apiVersion === "v1" || boost) {
        return [true, ""]
    }

    const [dynamicPvgComponent, l2PvgComponent] = await Promise.all([
        getDynamicPvgComponent({
            userOp,
            entryPoint,
            config: rpcHandler.config
        }),
        getL2PvgComponent({
            config: rpcHandler.config,
            userOp,
            entryPoint,
            gasPriceManager: rpcHandler.gasPriceManager,
            validate: true
        })
    ])
    const basePvgComponent = getBasePvgComponent({
        userOp,
        config: rpcHandler.config,
        dynamicPvgComponent
    })
    const requiredPvg = basePvgComponent + l2PvgComponent

    if (requiredPvg > userOp.preVerificationGas) {
        return [
            false,
            `preVerificationGas is not enough, required: ${requiredPvg}, got: ${userOp.preVerificationGas}`
        ]
    }

    return [true, ""]
}

const getUserOpValidationResult = async (
    rpcHandler: RpcHandler,
    userOp: UserOperation,
    entryPoint: Address
): Promise<{
    queuedUserOps: UserOperation[]
    validationResult: validation.ValidationResult & {
        storageMap: validation.StorageMap
        referencedContracts?: ReferencedCodeHashes
    }
}> => {
    const queuedUserOps: UserOperation[] =
        await rpcHandler.mempool.getQueuedOutstandingUserOps({
            userOp,
            entryPoint
        })
    const validationResult = await rpcHandler.validator.validateUserOp({
        userOp,
        queuedUserOps,
        entryPoint
    })

    return {
        queuedUserOps,
        validationResult
    }
}

export async function addToMempoolIfValid({
    rpcHandler,
    userOp: receivedUserOp,
    entryPoint,
    apiVersion,
    boost = false,
    receivedAt
}: {
    rpcHandler: RpcHandler
    userOp: UserOperation
    entryPoint: Address
    apiVersion: ApiVersion
    boost?: boolean
    receivedAt?: number
}): Promise<{ userOpHash: Hex; result: "added" | "queued" }> {
    rpcHandler.ensureEntryPointIsSupported(entryPoint)

    // Shared by eth_sendUserOperation and boost_sendUserOperation
    const userOp = dropNullPaymasterSignature({
        userOp: receivedUserOp,
        entryPoint
    })

    // Validate userOp fields (sync - fail fast before expensive async checks)
    const [fieldsValid, fieldsError] = rpcHandler.validateUserOpFields({
        userOp,
        entryPoint
    })
    if (!fieldsValid) {
        throw new RpcError(fieldsError, ValidationErrors.InvalidFields)
    }

    const logCtx = { sender: userOp.sender, apiVersion, boost }

    // Compute the hash first so cap-check rejections can be properly attributed.
    // getUserOpHash is local and synchronous for every version, so this adds
    // negligible latency before the expensive parallel block below.
    const userOpHash = await timed(
        rpcHandler.logger,
        "getUserOpHash",
        logCtx,
        () =>
            getUserOpHash({
                userOp,
                entryPointAddress: entryPoint,
                chainId: rpcHandler.config.chainId
            })
    )

    // From here on every log in this flow (incl. RPC transport lines fired by
    // validation) carries the hash.
    addLogContext({ userOpHash })

    // Per-transaction bundle-cap validation: an op that alone exceeds this
    // chain's per-tx gas or calldata-size cap can never be included in any
    // bundle, so reject it here instead of letting it black-hole in the mempool.
    // Must run before the parallel validation block (which runs on-chain
    // simulation) so that oversized ops are rejected before simulation fires.
    //
    // Each cap is only enforced when it is a PROVEN hard limit for this chain
    // (per-dimension: e.g. Polygon's byte cap is real, its gas cap is our
    // throughput choice). Rejecting against an unproven cap can reject a valid
    // userOp -- there the node is the judge: the op is accepted, sent alone if
    // needed, and only dropped on a ground-truth node rejection (executor).
    // Bytes are checked against the RAW hard cap (no safety margin): the
    // margin exists for multi-op packing estimates, and applying it here
    // would reject ops in the [90%, 100%) band that the node accepts.
    const { gasCap, byteCap, gasCapProven, byteCapProven } = getBundleCaps(
        rpcHandler.config
    )
    if (gasCapProven) {
        const singleOpGas = getLocalBundleGasLimit({
            config: rpcHandler.config,
            userOps: [userOp],
            beneficiary: rpcHandler.config.utilityWalletAddress
        })
        if (singleOpGas > gasCap) {
            const reason = `userOperation exceeds the per-transaction gas cap for this chain (cap: ${gasCap}, required: ~${singleOpGas})`
            rpcHandler.eventManager.emitFailedValidation(userOpHash, reason)
            throw new RpcError(reason, ValidationErrors.InvalidFields)
        }
    }
    if (byteCapProven) {
        const singleOpBytes = size(
            getSerializedHandleOpsTx({
                userOps: [userOp],
                entryPoint,
                chainId: rpcHandler.config.chainId,
                removeZeros: false
            })
        )
        if (singleOpBytes > byteCap) {
            const reason = `userOperation exceeds the per-transaction calldata size cap for this chain (cap: ${byteCap} bytes, size: ${singleOpBytes} bytes)`
            rpcHandler.eventManager.emitFailedValidation(userOpHash, reason)
            throw new RpcError(reason, ValidationErrors.InvalidFields)
        }
    }

    // Execute remaining async operations in parallel. Each step is timed
    // individually so the slowest can be identified from logs (wall-clock
    // latency = slowest step, not the sum).
    const [
        { queuedUserOps, validationResult },
        currentNonceSeq,
        [pvgSuccess, pvgErrorReason],
        [preMempoolSuccess, preMempoolError],
        [validEip7702Auth, validEip7702AuthError]
    ] = await Promise.all([
        timed(rpcHandler.logger, "getUserOpValidationResult", logCtx, () =>
            getUserOpValidationResult(rpcHandler, userOp, entryPoint)
        ),
        timed(rpcHandler.logger, "getNonceSeq", logCtx, () =>
            rpcHandler.getNonceSeq(userOp, entryPoint)
        ),
        timed(rpcHandler.logger, "validatePvg", logCtx, () =>
            validatePvg(apiVersion, rpcHandler, userOp, entryPoint, boost)
        ),
        timed(rpcHandler.logger, "preMempoolChecks", logCtx, () =>
            rpcHandler.preMempoolChecks(userOp, apiVersion, boost)
        ),
        timed(rpcHandler.logger, "validateEip7702Auth", logCtx, () =>
            rpcHandler.validateEip7702Auth({
                userOp,
                validateSignature: true
            })
        )
    ])

    // Validate eip7702Auth
    if (!validEip7702Auth) {
        rpcHandler.eventManager.emitFailedValidation(
            userOpHash,
            validEip7702AuthError
        )
        throw new RpcError(
            validEip7702AuthError,
            ValidationErrors.InvalidFields
        )
    }

    // Pre mempool validation
    if (!preMempoolSuccess) {
        rpcHandler.eventManager.emitFailedValidation(
            userOpHash,
            preMempoolError
        )
        throw new RpcError(preMempoolError, ValidationErrors.InvalidFields)
    }

    // PreVerificationGas validation
    if (!pvgSuccess) {
        rpcHandler.eventManager.emitFailedValidation(userOpHash, pvgErrorReason)
        throw new RpcError(pvgErrorReason, ValidationErrors.SimulateValidation)
    }

    // Nonce validation
    const [, userOpNonceSeq] = getNonceKeyAndSequence(userOp.nonce)
    if (userOpNonceSeq < currentNonceSeq) {
        const reason =
            "UserOperation failed validation with reason: AA25 invalid account nonce"
        rpcHandler.eventManager.emitFailedValidation(userOpHash, reason, "AA25")
        throw new RpcError(reason, ValidationErrors.InvalidFields)
    }

    if (userOpNonceSeq > currentNonceSeq + 10n) {
        const reason =
            "UserOperation failed validaiton with reason: AA25 invalid account nonce"
        rpcHandler.eventManager.emitFailedValidation(userOpHash, reason, "AA25")
        throw new RpcError(reason, ValidationErrors.InvalidFields)
    }

    if (userOpNonceSeq > currentNonceSeq + BigInt(queuedUserOps.length)) {
        rpcHandler.mempool.add(userOp, entryPoint)
        rpcHandler.eventManager.emitQueued(userOpHash)
        return { result: "queued", userOpHash }
    }

    // userOp validation
    if (rpcHandler.config.dangerousSkipUserOperationValidation) {
        const [isMempoolAddSuccess, mempoolAddError] =
            await rpcHandler.mempool.add(userOp, entryPoint)

        if (!isMempoolAddSuccess) {
            rpcHandler.eventManager.emitFailedValidation(
                userOpHash,
                mempoolAddError,
                getAAError(mempoolAddError)
            )
            throw new RpcError(mempoolAddError, ValidationErrors.InvalidFields)
        }
        return { result: "added", userOpHash }
    }

    // ERC-7562 scope rule validation
    rpcHandler.reputationManager.checkReputation(
        userOp,
        entryPoint,
        validationResult
    )

    await rpcHandler.mempool.checkEntityMultipleRoleViolation(
        entryPoint,
        userOp
    )

    // Finally, add to mempool
    const [isMempoolAddSuccess, mempoolAddError] = await rpcHandler.mempool.add(
        userOp,
        entryPoint,
        {
            referencedContracts: validationResult.referencedContracts,
            receivedAt
        }
    )

    if (!isMempoolAddSuccess) {
        rpcHandler.eventManager.emitFailedValidation(
            userOpHash,
            mempoolAddError,
            getAAError(mempoolAddError)
        )
        throw new RpcError(mempoolAddError, ValidationErrors.InvalidFields)
    }

    return { result: "added", userOpHash }
}

export const ethSendUserOperationHandler = createMethodHandler({
    method: "eth_sendUserOperation",
    schema: sendUserOperationSchema,
    handler: async ({ rpcHandler, params, apiVersion }) => {
        const handlerStart = performance.now()
        const receivedAt = Date.now()
        const [userOp, entryPoint] = params

        const boost =
            userOp.maxFeePerGas === 0n && userOp.maxPriorityFeePerGas === 0n

        rpcHandler.logger.info(
            { sender: userOp.sender, apiVersion, boost, entryPoint },
            "[timing] eth_sendUserOperation received"
        )

        let status: "added" | "queued" | "rejected" = "rejected"
        let resolvedUserOpHash: Hex | undefined
        try {
            const { result, userOpHash } = await addToMempoolIfValid({
                rpcHandler,
                userOp,
                entryPoint,
                apiVersion,
                boost,
                receivedAt
            })

            status = result
            resolvedUserOpHash = userOpHash

            rpcHandler.eventManager.emitReceived(userOpHash)

            return userOpHash
        } catch (error) {
            status = "rejected"
            throw error
        } finally {
            rpcHandler.metrics.userOperationsReceived
                .labels({
                    status,
                    type: userOp.eip7702Auth ? "7702" : "regular"
                })
                .inc()

            rpcHandler.logger.info(
                {
                    sender: userOp.sender,
                    apiVersion,
                    boost,
                    status,
                    // Only set when defined: an explicit `undefined` would
                    // clobber the hash the log-context mixin already merged in,
                    // making rejected ops unfindable by hash.
                    ...(resolvedUserOpHash
                        ? { userOpHash: resolvedUserOpHash }
                        : {}),
                    ms: Math.round(performance.now() - handlerStart)
                },
                "[timing] eth_sendUserOperation total"
            )
        }
    }
})
