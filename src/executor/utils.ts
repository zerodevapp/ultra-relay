import {
    EntryPointV06Abi,
    EntryPointV07Abi,
    type PackedUserOperation,
    type UserOpInfo,
    type UserOperation,
    type UserOperation07
} from "@alto/types"
import {
    type Logger,
    hasPaymaster,
    isVersion06,
    isVersion07,
    maxBigInt,
    scaleBigIntByPercent,
    toPackedUserOp
} from "@alto/utils"
import * as sentry from "@sentry/node"
import {
    type Account,
    type Address,
    type BaseError,
    type Hex,
    encodeFunctionData,
    toBytes
} from "viem"
import type { SignedAuthorizationList } from "viem"
import type { AltoConfig } from "../createConfig"
import { EIP2780_MAX_AUTH_GAS, getEip7702AuthAddress } from "../utils/eip7702"
import { EIP8037_NEW_SLOT_STATE_GAS } from "../utils/eip8037"

// Gas the bundle's EIP-7702 authorizations cost on top of running its
// userOperations. This is the bundle's worst case; the quote's
// getEip7702Overhead has one userOperation's exact cost.
// diverges from upstream #776: upstream has this inline in getBundleGasLimit.
// The entry check and packing need it too, see ADR 0009
export const getEip7702AuthGas = ({
    config,
    userOps
}: {
    config: AltoConfig
    userOps: UserOperation[]
}): bigint => {
    const authCount = getAuthorizationListFromUserOps(userOps)?.length ?? 0
    // Under EIP-2780, state at inclusion time is unknown here, so assume
    // each authority is a new account without a delegation indicator
    const perAuthGas = config.supportsEip2780 ? EIP2780_MAX_AUTH_GAS : 40_000n

    return BigInt(authCount) * perAuthGas
}

// Gas for the EntryPoint's refunds of unused prefund. Under EIP-8037 a refund
// into an empty deposit creates the slot, after the userOperation's gas cost is
// fixed. We do not read the deposits, so this is the bundle's worst case. A
// paymaster's deposit already exists, and without a maxFeePerGas there is no
// prefund.
// diverges from upstream #782: upstream bills this gas but does not reserve it,
// so a userOperation with tight gas limits runs out of gas on every attempt,
// see ADR 0009
export const getRefundReserveGas = ({
    config,
    userOps
}: {
    config: AltoConfig
    userOps: UserOperation[]
}): bigint => {
    if (!config.supportsEip8037) {
        return 0n
    }

    const refundCount = userOps.filter(
        (userOp) => userOp.maxFeePerGas > 0n && !hasPaymaster(userOp)
    ).length

    return BigInt(refundCount) * EIP8037_NEW_SLOT_STATE_GAS
}

// EIP-7623 / EIP-7976: the least gas the chain charges for this handleOps
// calldata. A gasLimit below the calldata floor is invalid. Zero when the chain
// supports neither.
export const getCalldataFloorGas = ({
    config,
    userOps,
    beneficiary,
    calldata
}: {
    config: AltoConfig
    userOps: UserOperation[]
    beneficiary: Address
    calldata?: Hex // The handleOps calldata of userOps, when already encoded
}): bigint => {
    // Return before encoding: packing calls this for every candidate
    // userOperation.
    if (!(config.supportsEip7623 || config.supportsEip7976)) {
        return 0n
    }

    const bytes = toBytes(
        calldata ?? encodeHandleOpsCalldata({ userOps, beneficiary })
    )

    if (config.supportsEip7976) {
        return (
            config.transactionGasStipend +
            BigInt(bytes.length) * config.eip7976FloorPerByteGas
        )
    }

    const nonZeroBytes = BigInt(bytes.filter((byte) => byte !== 0).length)
    const zeroBytes = BigInt(bytes.length) - nonZeroBytes
    const tokens = zeroBytes + nonZeroBytes * config.eip7623TokensPerNonzeroByte

    return (
        config.transactionGasStipend + tokens * config.eip7623FloorPerTokenGas
    )
}

// Our local gas estimate for a bundle, before chain-specific overhead and the
// executor's multiplier and rounding.
// diverges from upstream #775: upstream has this inline in getBundleGasLimit.
// The entry check and packing need the same number, because the bundle caps rely
// on them predicting the submitted limit (ADR 0001), see ADR 0009
export const getLocalBundleGasLimit = ({
    config,
    userOps,
    beneficiary,
    aa95GasFloor,
    calldata
}: {
    config: AltoConfig
    userOps: UserOperation[]
    beneficiary: Address
    // Pass it when already known, to skip encoding every userOperation
    aa95GasFloor?: bigint
    calldata?: Hex // The handleOps calldata of userOps, when already encoded
}): bigint => {
    const executionGas =
        (aa95GasFloor ?? calculateAA95GasFloor({ userOps, beneficiary })) +
        getEip7702AuthGas({ config, userOps }) +
        getRefundReserveGas({ config, userOps })

    // Add 5% safety margin to local estimates.
    // diverges from upstream #725: upstream scales by executorGasMultiplier
    // here. Our executor still applies that when it sends, see ADR 0009
    return scaleBigIntByPercent(
        maxBigInt(
            executionGas,
            getCalldataFloorGas({ config, userOps, beneficiary, calldata })
        ),
        105n
    )
}

export const getBundleGasLimit = async ({
    config,
    userOps,
    entryPoint,
    executorAddress
}: {
    config: AltoConfig
    userOps: UserOperation[]
    entryPoint: Address
    executorAddress: Address
}): Promise<bigint> => {
    const { rpcGasEstimate, publicClient } = config

    // On some chains we can't rely on local calculations and have to estimate the gasLimit from RPC
    if (rpcGasEstimate) {
        // For 7702 userOps, we need to include the authorizationList so the RPC
        // can properly simulate with the delegated code in place
        const authorizationList = getAuthorizationListFromUserOps(userOps)

        return await publicClient.estimateGas({
            to: entryPoint,
            account: executorAddress,
            data: encodeHandleOpsCalldata({
                userOps,
                beneficiary: executorAddress
            }),
            // diverges from upstream #676: no key when there is none, see ADR 0009
            ...(authorizationList ? { authorizationList } : {})
        })
    }

    return getLocalBundleGasLimit({
        config,
        userOps,
        beneficiary: executorAddress
    })
}

export const isTransactionUnderpricedError = (e: BaseError) => {
    const transactionUnderPriceError = e.walk((e: any) =>
        e?.message
            ?.toLowerCase()
            .includes("replacement transaction underpriced")
    )
    return transactionUnderPriceError !== null
}

// The two production oversize rejections, and ONLY those: geth
// ErrOversizedData ("oversized data: transaction size N, limit 131072") and
// EIP-7825's per-tx gas cap ("gas limit too high", code -32003). Both are
// deterministic for a given tx, so acting on them (drop a lone op) is safe.
// Deliberately NOT matching broader strings like "exceeds block gas limit" or
// "intrinsic gas too high" -- those can be transient and matching them would
// permanently drop a valid userOp via the lone-op path.
export const isOversizedBundleError = (e: BaseError): boolean => {
    const oversizeStrings = ["oversized data", "gas limit too high"]
    const match = e.walk((node) => {
        const { message, details } = node as Partial<
            Pick<BaseError, "message" | "details">
        >
        const text = `${message ?? ""} ${details ?? ""}`.toLowerCase()
        return oversizeStrings.some((s) => text.includes(s))
    })
    return match !== null
}

// V7 source: https://github.com/eth-infinitism/account-abstraction/blob/releases/v0.7/contracts/core/EntryPoint.sol
// V6 source: https://github.com/eth-infinitism/account-abstraction/blob/fa61290d37d079e928d92d53a122efcc63822214/contracts/core/EntryPoint.sol#L236
export function calculateAA95GasFloor({
    userOps,
    beneficiary
}: { userOps: UserOperation[]; beneficiary: Address }): bigint {
    let gasFloor = 0n

    for (const userOp of userOps) {
        if (isVersion07(userOp)) {
            const totalGas =
                userOp.callGasLimit +
                (userOp.paymasterPostOpGasLimit || 0n) +
                10_000n // INNER_GAS_OVERHEAD

            gasFloor += (totalGas * 64n) / 63n

            // AA95 check happens after verification + paymaster verification
            gasFloor +=
                userOp.verificationGasLimit +
                (userOp.paymasterVerificationGasLimit || 0n)

            // There is a ~27,170 gas overhead for EntryPoint's re-entrency check
            gasFloor += 30_000n

            // There is a variable gas overhead for calldata gas when calling handleOps
            const calldata = encodeHandleOpsCalldata({
                userOps: [userOp],
                beneficiary
            })
            const handleOpsCalldataCost = toBytes(calldata)
                .map((x) => (x === 0 ? 4 : 16))
                .reduce((sum, x) => sum + x)

            gasFloor += BigInt(handleOpsCalldataCost)
        } else {
            gasFloor +=
                userOp.callGasLimit + userOp.verificationGasLimit + 5000n

            // AA95 check happens after verification + paymaster verification
            gasFloor += userOp.verificationGasLimit

            // There is a ~27,179 gas overhead for EntryPoint's re-entrency check
            gasFloor += 30_000n

            // There is a variable gas overhead for calldata gas when calling handleOps
            const calldata = encodeHandleOpsCalldata({
                userOps: [userOp],
                beneficiary
            })
            const handleOpsCalldataCost = toBytes(calldata)
                .map((x) => (x === 0 ? 4 : 16))
                .reduce((sum, x) => sum + x)

            gasFloor += BigInt(handleOpsCalldataCost)
        }
    }

    return gasFloor
}

export const getUserOpHashes = (userOpInfos: UserOpInfo[]) => {
    return userOpInfos.map(({ userOpHash }) => userOpHash)
}

export const packUserOps = (userOps: UserOperation[]) => {
    if (userOps.length === 0) {
        return []
    }

    const is06 = isVersion06(userOps[0])

    const packedUserOps = is06
        ? userOps
        : userOps.map((userOp) => toPackedUserOp(userOp as UserOperation07))

    return packedUserOps as PackedUserOperation[]
}

export const encodeHandleOpsCalldata = ({
    userOps,
    beneficiary
}: {
    userOps: UserOperation[]
    beneficiary: Address
}): Hex => {
    const isV06 = isVersion06(userOps[0])
    const packedUserOps = packUserOps(userOps)

    return encodeFunctionData({
        abi: isV06 ? EntryPointV06Abi : EntryPointV07Abi,
        functionName: "handleOps",
        args: [packedUserOps, beneficiary]
    })
}

export const getAuthorizationListFromUserOps = (
    userOps: UserOperation[]
): SignedAuthorizationList | undefined => {
    const authMap = new Map<Address, SignedAuthorizationList[number]>()

    // Deduplicate EIP-7702 auths if userOp.sender has multiple same eip7702Auth fields.
    for (const userOp of userOps) {
        const { eip7702Auth, sender } = userOp
        if (eip7702Auth && !authMap.has(sender)) {
            authMap.set(sender, {
                address: getEip7702AuthAddress(eip7702Auth),
                chainId: eip7702Auth.chainId,
                nonce: eip7702Auth.nonce,
                r: eip7702Auth.r,
                s: eip7702Auth.s,
                v: eip7702Auth.v,
                yParity: eip7702Auth.yParity
            })
        }
    }

    const authList = Array.from(authMap.values()) as SignedAuthorizationList
    return authList.length > 0 ? authList : undefined
}

export const getAuthorizationList = (
    userOpInfos: UserOpInfo[]
): SignedAuthorizationList | undefined =>
    getAuthorizationListFromUserOps(userOpInfos.map(({ userOp }) => userOp))

export async function flushStuckTransaction({
    config,
    wallet,
    gasPrice,
    logger
}: {
    config: AltoConfig
    wallet: Account
    gasPrice: bigint
    logger: Logger
}) {
    const publicClient = config.publicClient
    const walletClient = config.walletClients.public

    const latestNonce = await publicClient.getTransactionCount({
        address: wallet.address,
        blockTag: "latest"
    })
    const pendingNonce = await publicClient.getTransactionCount({
        address: wallet.address,
        blockTag: "pending"
    })

    logger.debug(
        { latestNonce, pendingNonce, wallet: wallet.address },
        "checking for stuck transactions"
    )

    // same nonce is okay
    if (latestNonce === pendingNonce) {
        return
    }

    // one nonce ahead is also okay
    if (latestNonce + 1 === pendingNonce) {
        return
    }

    logger.info(
        { latestNonce, pendingNonce, wallet: wallet.address },
        "found stuck transaction, flushing"
    )

    for (
        let nonceToFlush = latestNonce;
        nonceToFlush < pendingNonce;
        nonceToFlush++
    ) {
        try {
            const txHash = await walletClient.sendTransaction({
                account: wallet,
                to: wallet.address,
                value: 0n,
                nonce: nonceToFlush,
                maxFeePerGas: gasPrice,
                maxPriorityFeePerGas: gasPrice
            })

            logger.debug(
                { txHash, nonce: nonceToFlush, wallet: wallet.address },
                "flushed stuck transaction"
            )
        } catch (e) {
            sentry.captureException(e)
            logger.warn({ error: e }, "error flushing stuck transaction")
        }
    }
}
