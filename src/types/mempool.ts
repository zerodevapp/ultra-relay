import type { HexData32, UserOpInfo } from "@alto/types"
import type { Address, Prettify, TransactionReceipt } from "viem"
import type { EntryPointVersion } from "viem/account-abstraction"
import type { Account } from "viem/accounts"

export type { EntryPointVersion }

export type SubmittedBundleInfo = {
    uid: string
    transactionHash: HexData32
    previousTransactionHashes: HexData32[]
    transactionRequest: {
        maxFeePerGas: bigint
        maxPriorityFeePerGas: bigint
        nonce: number
    }
    bundle: UserOperationBundle
    executor: Account
    lastReplaced: number
}

export type UserOperationBundle = {
    entryPoint: Address
    version: EntryPointVersion
    userOps: UserOpInfo[]
    submissionAttempts: number
}

export type RejectedUserOp = Prettify<
    UserOpInfo & {
        reason: string
    }
>

export type BundleResult =
    | {
          success: true
          transactionHash: HexData32
          // Set when a sync send returned the inclusion receipt.
          receipt?: TransactionReceipt
          transactionRequest: {
              maxFeePerGas: bigint
              maxPriorityFeePerGas: bigint
              nonce: number
          }
          userOpsBundled: UserOpInfo[]
          rejectedUserOps: RejectedUserOp[]
      }
    | {
          success: false
          reason:
              | "filterops_failed"
              | "filterops_unhandled_error"
              | "filterops_transport_error"
              | "insufficient_funds"
              | "generic_error"
              | "oversized_bundle"
              | "send_transport_error"
          rejectedUserOps: RejectedUserOp[]
          recoverableOps: UserOpInfo[]
      }
