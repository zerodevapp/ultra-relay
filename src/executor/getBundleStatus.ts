import type { UserOperationReceipt } from "@alto/types"
import type { Logger } from "pino"
import type { Hex, PublicClient } from "viem"
import type { SubmittedBundleInfo } from "../types/mempool"
import { parseUserOpReceipt } from "../utils/userop"

// The exact object publicClient.getTransactionReceipt resolves to, so the
// receipt can be handed to cost accounting without a second fetch.
export type BundleTransactionReceipt = Awaited<
    ReturnType<PublicClient["getTransactionReceipt"]>
>

export type BundleIncluded = {
    status: "included"
    // Lacks a userOp whose UserOperationEvent the receipt does not carry.
    userOpReceipts: Partial<Record<Hex, UserOperationReceipt>>
    transactionHash: Hex
    blockNumber: bigint
    receipt: BundleTransactionReceipt
}

export type BundleReverted = {
    status: "reverted"
    blockNumber: bigint
    transactionHash: Hex
    receipt: BundleTransactionReceipt
}

export type BundleNotFound = {
    status: "not_found"
}

export type BundleStatus<
    status extends "included" | "reverted" | "not_found" =
        | "included"
        | "reverted"
        | "not_found"
> =
    | (status extends "included" ? BundleIncluded : never)
    | (status extends "reverted" ? BundleReverted : never)
    | (status extends "not_found" ? BundleNotFound : never)

// Return the status of the bundling transaction.
export const getBundleStatus = async ({
    publicClient,
    submittedBundle,
    logger
}: {
    submittedBundle: SubmittedBundleInfo
    publicClient: PublicClient
    logger: Logger
}): Promise<BundleStatus> => {
    const {
        transactionHash: currentHash,
        previousTransactionHashes: previousHashes,
        bundle
    } = submittedBundle

    const receipts = await Promise.all(
        [currentHash, ...previousHashes].map((hash) =>
            publicClient.getTransactionReceipt({ hash }).catch(() => undefined)
        )
    )

    return bundleStatusFromReceipts(bundle, receipts, logger)
}

// Also used for the receipt a sync send returns, so both paths agree.
export const bundleStatusFromReceipts = (
    bundle: SubmittedBundleInfo["bundle"],
    receipts: (BundleTransactionReceipt | undefined)[],
    logger: Logger
): BundleStatus => {
    const included = receipts.find((receipt) => receipt?.status === "success")

    // If any of the txs are included.
    if (included) {
        const { userOps } = bundle
        const { blockNumber, transactionHash } = included
        const userOpDetails: Partial<Record<Hex, UserOperationReceipt>> = {}

        for (const { userOpHash } of userOps) {
            // diverges from upstream #604: upstream lets this throw fail the
            // status check of every pending bundle and shut the relay down.
            // The receipt lacks the userOp's event when our local hash
            // differs from the EntryPoint's, so leave it out, log it and keep
            // the others' receipts, see ADR 0008
            try {
                userOpDetails[userOpHash] = parseUserOpReceipt(
                    userOpHash,
                    included
                )
            } catch (err) {
                logger.error(
                    { err, userOpHash, transactionHash },
                    "included bundle has no UserOperationEvent for this userOp, our userOpHash differs from the EntryPoint's"
                )
            }
        }

        return {
            status: "included",
            userOpReceipts: userOpDetails,
            transactionHash,
            blockNumber,
            receipt: included
        }
    }

    const reverted = receipts.find((receipt) => receipt?.status === "reverted")

    // If any of the txs reverted.
    if (reverted) {
        const { blockNumber, transactionHash } = reverted
        return {
            status: "reverted",
            blockNumber,
            transactionHash,
            receipt: reverted
        }
    }

    // If none of the receipts are included or reverted, return not_found.
    return { status: "not_found" }
}
