// Production cross-check for user operation hashing. A later PR rewrites
// hashing; this proves today's getUserOpHash agrees with the userOpHash each
// EntryPoint actually emitted on production chains, and is rerun on that PR.
//
// For every transaction in src/utils/__fixtures__/productionUserOpTxs.json it
// decodes handleOps, recomputes each user operation's hash with today's
// getUserOpHash (0.8 calls the EntryPoint over that chain's RPC), and compares
// it with the receipt's UserOperationEvent for the same (sender, nonce). It
// needs network access, so it is not part of CI or the unit tests.
//
// Run from the repo root:
//   BETTER_STACK_TOKEN= pnpm exec tsx --tsconfig src/tsconfig.json src/scripts/crossCheckUserOpHashes.mts
// The empty BETTER_STACK_TOKEN stops the src logger, which these imports
// reach, from shipping logs to Better Stack. The .mts extension enables
// top-level await.
//
// Each chain's RPC can be overridden with RPC_URL_<chainId>, for example
// RPC_URL_8453=https://mainnet.base.org. Defaults (public, checked 2026-12-14):
//   56     https://bsc-rpc.publicnode.com
//   137    https://polygon-bor-rpc.publicnode.com
//   8453   https://base-rpc.publicnode.com
//   43114  https://avalanche-c-chain-rpc.publicnode.com
//   57073  https://rpc-gel.inkonchain.com
//
// It prints one line per user operation, a summary per EntryPoint version and
// last `CROSS_CHECK_DONE matched=<m> explained=<e> total=<t>`. It exits 0 only
// when every user operation is MATCH or a proven STATE_CHANGED, no transaction
// is unsupported or failed to load, and each version has at least 10 MATCH.
//
// Warning for the hashing rewrite (PR 2, upstream Alto #604): STATE_CHANGED is
// a valid explanation only while 0.8 hashing reads chain state, as today's
// getUserOpHashV08 does with an eth_call. Once 0.8 hashing is local (viem), a
// mismatch on a 0x7702 user operation without an authorization is the
// expected #604 regression, not a re-delegation, so PR 2 must remove this
// explanation or count STATE_CHANGED as a failure. The current production
// sample has no 0x7702 user operation, so the synthetic fixture entry
// v08-7702-short-no-auth-delegated is the only guard for that regression.

import { readFileSync } from "node:fs"
import {
    http,
    type Address,
    BaseError,
    type Hex,
    type PublicClient,
    type SignedAuthorization,
    createPublicClient,
    decodeFunctionData,
    isAddressEqual,
    pad,
    parseEventLogs,
    size,
    slice,
    toHex
} from "viem"
import { recoverAuthorizationAddress } from "viem/utils"
import type { PackedUserOperation, UserOperation } from "../types"
import { EntryPointV06Abi, EntryPointV07Abi } from "../types/contracts"
import { getUserOpHash, toUnpackedUserOp } from "../utils/userop"

type Version = "0.6" | "0.7" | "0.8"
type Outcome = "MATCH" | "MISMATCH" | "ERROR" | "STATE_CHANGED" | "UNVERIFIED"

const versions: Version[] = ["0.6", "0.7", "0.8"]
const outcomes: Outcome[] = [
    "MATCH",
    "MISMATCH",
    "ERROR",
    "STATE_CHANGED",
    "UNVERIFIED"
]
const minMatchesPerVersion = 10

const entryPoints: Record<Version, Address> = {
    "0.6": "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789",
    "0.7": "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
    "0.8": "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108"
}

const defaultRpcUrls: Record<number, string> = {
    56: "https://bsc-rpc.publicnode.com",
    137: "https://polygon-bor-rpc.publicnode.com",
    8453: "https://base-rpc.publicnode.com",
    43114: "https://avalanche-c-chain-rpc.publicnode.com",
    57073: "https://rpc-gel.inkonchain.com"
}

// The fields of a decoded handleOps user operation that the output needs,
// plus a deferred unpack, so an unpack failure is reported per user operation.
type DecodedUserOp = {
    sender: Address
    nonce: bigint
    initCode: Hex
    paymasterAndData: Hex
    boosted: boolean
    toUserOp: () => UserOperation
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const controlCharacters = /[\x00-\x1f\x7f]/g

// Lines carry RPC-derived text (errors, revert reasons), so control characters
// are printed escaped as \xNN and cannot drive the terminal.
const print = (line: string) =>
    process.stdout.write(
        `${line.replace(
            controlCharacters,
            (character) =>
                `\\x${character.charCodeAt(0).toString(16).padStart(2, "0")}`
        )}\n`
    )

// viem's shortMessage keeps a revert reason (on its own line) but drops the
// long details block; the reason is kept on the same output line.
function errorMessage(error: unknown) {
    if (error instanceof BaseError) {
        return error.shortMessage.replaceAll("\n", " ")
    }
    return error instanceof Error ? error.message : String(error)
}

const clients = new Map<number, PublicClient>()

function getPublicClient(chainId: number): PublicClient {
    const existing = clients.get(chainId)
    if (existing) {
        return existing
    }
    const url = process.env[`RPC_URL_${chainId}`] || defaultRpcUrls[chainId]
    if (!url) {
        throw new Error(`no RPC for chain ${chainId}, set RPC_URL_${chainId}`)
    }
    const publicClient = createPublicClient({
        // An RPC-supplied OffchainLookup revert must not make this script
        // fetch an arbitrary URL.
        ccipRead: false,
        transport: http(url, { timeout: 10_000, retryCount: 1 })
    })
    clients.set(chainId, publicClient)
    return publicClient
}

async function loadTransaction({
    chainId,
    txHash
}: {
    chainId: number
    txHash: Hex
}) {
    const publicClient = getPublicClient(chainId)
    // allSettled, so a failure does not leave the sibling request running.
    const [txResult, receiptResult] = await Promise.allSettled([
        publicClient.getTransaction({ hash: txHash }),
        publicClient.getTransactionReceipt({ hash: txHash })
    ])
    if (txResult.status === "rejected") {
        throw txResult.reason
    }
    if (receiptResult.status === "rejected") {
        throw receiptResult.reason
    }
    const tx = txResult.value
    const receipt = receiptResult.value
    // Never trust an RPC to answer for the hash that was asked for.
    const requested = txHash.toLowerCase()
    if (
        tx.hash.toLowerCase() !== requested ||
        receipt.transactionHash.toLowerCase() !== requested
    ) {
        throw new Error(
            `RPC answered for another transaction: tx=${tx.hash} receipt=${receipt.transactionHash}`
        )
    }
    const authorizationList: readonly SignedAuthorization[] =
        tx.type === "eip7702" ? tx.authorizationList : []
    const authorizations = await Promise.all(
        authorizationList.map(async (authorization) => ({
            authority: await recoverAuthorizationAddress({ authorization }),
            authorization
        }))
    )
    return { publicClient, tx, receipt, authorizations }
}

// unPackInitCode throws on the 2-byte 0x7702 initCode some bundlers pack, so
// only that exact value is unpacked here; production helpers stay unchanged.
function unpackUserOp(packedUserOp: PackedUserOperation): UserOperation {
    const { initCode } = packedUserOp
    if (initCode === "0x7702") {
        return {
            ...toUnpackedUserOp({ ...packedUserOp, initCode: "0x" }),
            factory: "0x7702",
            factoryData: null
        }
    }
    if (initCode !== "0x" && size(initCode) < 20) {
        throw new Error(`unsupported short initCode ${initCode}`)
    }
    return toUnpackedUserOp(packedUserOp)
}

// Returns null when the input is not a handleOps call.
function decodeHandleOps({
    version,
    input
}: {
    version: Version
    input: Hex
}): DecodedUserOp[] | null {
    if (version === "0.6") {
        const { functionName, args } = decodeFunctionData({
            abi: EntryPointV06Abi,
            data: input
        })
        if (functionName !== "handleOps") {
            return null
        }
        return args[0].map((userOp) => ({
            sender: userOp.sender,
            nonce: userOp.nonce,
            initCode: userOp.initCode,
            paymasterAndData: userOp.paymasterAndData,
            boosted:
                userOp.maxFeePerGas === 0n &&
                userOp.maxPriorityFeePerGas === 0n,
            toUserOp: () => ({ ...userOp })
        }))
    }

    // EntryPoint 0.8 handleOps shares the 0.7 ABI.
    const { functionName, args } = decodeFunctionData({
        abi: EntryPointV07Abi,
        data: input
    })
    if (functionName !== "handleOps") {
        return null
    }
    return args[0].map((packedUserOp) => ({
        sender: packedUserOp.sender,
        nonce: packedUserOp.nonce,
        initCode: packedUserOp.initCode,
        paymasterAndData: packedUserOp.paymasterAndData,
        // gasFees packs maxPriorityFeePerGas and maxFeePerGas.
        boosted: BigInt(packedUserOp.gasFees) === 0n,
        toUserOp: () => unpackUserOp(packedUserOp)
    }))
}

// A 0.8 hash of a user operation with a 0x7702 initCode reads the sender's
// delegate at the latest block. If the sender re-delegated since the
// transaction, recompute with the delegate it had then; only an exact match
// with the emitted hash counts as explained.
// Valid only while 0.8 hashing reads chain state: after the local-hashing
// rewrite (PR 2, upstream #604) remove this or count STATE_CHANGED as a
// failure (see the header).
// Returns a new outcome, a note to append to the original outcome, or null.
async function explainRedelegation({
    publicClient,
    userOp,
    chainId,
    blockNumber,
    emittedHash
}: {
    publicClient: PublicClient
    userOp: UserOperation
    chainId: number
    blockNumber: bigint
    emittedHash: Hex
}): Promise<{ outcome: Outcome; detail: string } | { note: string } | null> {
    let historicalCode: Hex
    try {
        historicalCode =
            (await publicClient.getCode({
                address: userOp.sender,
                blockNumber
            })) ?? "0x"
    } catch (error) {
        return {
            outcome: "UNVERIFIED",
            detail: `historical getCode failed: ${errorMessage(error)}`
        }
    }

    let currentCode: Hex
    try {
        currentCode =
            (await publicClient.getCode({ address: userOp.sender })) ?? "0x"
    } catch (error) {
        return {
            note: `re-delegation not checked, current getCode failed: ${errorMessage(error)}`
        }
    }

    if (
        historicalCode === currentCode ||
        size(historicalCode) !== 23 ||
        !historicalCode.startsWith("0xef0100")
    ) {
        return null
    }

    // Today's 0.8 path overrides the sender's code with 0xef0100 || address,
    // so only the address matters; the signature fields are dummies.
    const dummy = pad("0x", { size: 32 })
    try {
        const userOpHash = await getUserOpHash({
            userOp: {
                ...userOp,
                eip7702Auth: {
                    address: slice(historicalCode, 3),
                    chainId,
                    nonce: 0,
                    r: dummy,
                    s: dummy,
                    yParity: 0
                }
            },
            entryPointAddress: entryPoints["0.8"],
            chainId,
            publicClient
        })
        if (userOpHash === emittedHash) {
            return {
                outcome: "STATE_CHANGED",
                detail: `historical=${historicalCode} current=${currentCode}`
            }
        }
    } catch {
        // Keep the original MISMATCH or ERROR.
    }
    return null
}

const txs: { chainId: number; txHash: Hex }[] = JSON.parse(
    readFileSync(
        new URL(
            "../utils/__fixtures__/productionUserOpTxs.json",
            import.meta.url
        ),
        "utf8"
    )
)

const counts = Object.fromEntries(
    versions.map((version) => [
        version,
        Object.fromEntries(outcomes.map((outcome) => [outcome, 0]))
    ])
) as Record<Version, Record<Outcome, number>>
let unsupportedTxs = 0
let failedTxs = 0
const maxConsecutiveLoadFailures = 3
const consecutiveLoadFailures = new Map<number, number>()

for (const { chainId, txHash } of txs) {
    const chainFailures = consecutiveLoadFailures.get(chainId) ?? 0
    if (chainFailures >= maxConsecutiveLoadFailures) {
        failedTxs++
        print(
            `TX_ERROR chain=${chainId} tx=${txHash} chain skipped after repeated RPC failures`
        )
        continue
    }
    let loaded: Awaited<ReturnType<typeof loadTransaction>>
    try {
        loaded = await loadTransaction({ chainId, txHash })
        consecutiveLoadFailures.set(chainId, 0)
    } catch (error) {
        consecutiveLoadFailures.set(chainId, chainFailures + 1)
        failedTxs++
        print(`TX_ERROR chain=${chainId} tx=${txHash} ${errorMessage(error)}`)
        continue
    }
    const { publicClient, tx, receipt, authorizations } = loaded

    const to = tx.to
    const version = versions.find(
        (candidate) => to && isAddressEqual(to, entryPoints[candidate])
    )
    let decodedUserOps: DecodedUserOp[] | null = null
    let unsupportedReason = "not an EntryPoint 0.6, 0.7 or 0.8 address"
    if (version) {
        try {
            decodedUserOps = decodeHandleOps({ version, input: tx.input })
            unsupportedReason = "not a handleOps call"
        } catch (error) {
            unsupportedReason = errorMessage(error)
        }
    }
    if (!(version && decodedUserOps)) {
        unsupportedTxs++
        print(
            `UNSUPPORTED chain=${chainId} tx=${txHash} to=${to} selector=${tx.input.slice(0, 10)} ${unsupportedReason}`
        )
        continue
    }

    const entryPointAddress = entryPoints[version]
    // UserOperationEvent has the same signature in 0.6, 0.7 and 0.8.
    const events = parseEventLogs({
        abi: EntryPointV07Abi,
        eventName: "UserOperationEvent",
        logs: receipt.logs
    }).filter((log) => isAddressEqual(log.address, entryPointAddress))

    print(
        `tx chain=${chainId} v${version} ${txHash} userOps=${decodedUserOps.length} authorizations=${authorizations.length}`
    )

    for (const decoded of decodedUserOps) {
        // Assumes the last tuple for this authority was the one applied
        // (EIP-7702 skips tuples with a stale nonce or a wrong chain id). A
        // wrong pick can only produce a MISMATCH, never a false MATCH.
        const authorization = authorizations.findLast(({ authority }) =>
            isAddressEqual(authority, decoded.sender)
        )?.authorization
        const hasEip7702InitCode = decoded.initCode.startsWith("0x7702")
        // Match by (sender, nonce), not position: one transaction may carry
        // several user operations from the same sender.
        const event = events.find(
            ({ args }) =>
                isAddressEqual(args.sender, decoded.sender) &&
                args.nonce === decoded.nonce
        )

        let outcome: Outcome
        let detail: string
        let userOp: UserOperation | undefined
        try {
            if (!event) {
                throw new Error("no UserOperationEvent for (sender, nonce)")
            }
            const unpackedUserOp = decoded.toUserOp()
            userOp = authorization
                ? {
                      ...unpackedUserOp,
                      eip7702Auth: {
                          address: authorization.address,
                          chainId: authorization.chainId,
                          nonce: authorization.nonce,
                          r: authorization.r,
                          s: authorization.s,
                          // viem's RPC formatter always sets yParity.
                          yParity: authorization.yParity ?? 0
                      }
                  }
                : unpackedUserOp
            const userOpHash = await getUserOpHash({
                userOp,
                entryPointAddress,
                chainId,
                publicClient
            })
            if (userOpHash === event.args.userOpHash) {
                outcome = "MATCH"
                detail = userOpHash
            } else {
                outcome = "MISMATCH"
                detail = `computed=${userOpHash} emitted=${event.args.userOpHash}`
            }
        } catch (error) {
            outcome = "ERROR"
            detail = errorMessage(error)
        }

        if (
            outcome !== "MATCH" &&
            version === "0.8" &&
            hasEip7702InitCode &&
            !authorization &&
            event &&
            userOp
        ) {
            const explanation = await explainRedelegation({
                publicClient,
                userOp,
                chainId,
                blockNumber: receipt.blockNumber,
                emittedHash: event.args.userOpHash
            })
            if (explanation && "note" in explanation) {
                detail = `${detail} (${explanation.note})`
            } else if (explanation) {
                detail = `${explanation.detail} (was ${outcome}: ${detail})`
                outcome = explanation.outcome
            }
        }

        const flags = [
            decoded.initCode !== "0x" && !hasEip7702InitCode && "deploy",
            decoded.paymasterAndData !== "0x" && "paymaster",
            decoded.boosted && "boosted",
            (authorization || hasEip7702InitCode) && "7702"
        ].filter(Boolean)
        const showInitCode =
            hasEip7702InitCode ||
            (decoded.initCode !== "0x" && size(decoded.initCode) < 20)

        counts[version][outcome]++
        print(
            `  chain=${chainId} v${version} sender=${decoded.sender} nonce=${toHex(decoded.nonce)} flags=${flags.join(",") || "-"}${showInitCode ? ` initCode=${decoded.initCode}` : ""} ${outcome} ${detail}`
        )
    }
}

let matched = 0
let explained = 0
let total = 0
let enoughMatches = true
print("")
for (const version of versions) {
    const versionCounts = counts[version]
    const versionTotal = outcomes.reduce(
        (sum, outcome) => sum + versionCounts[outcome],
        0
    )
    matched += versionCounts.MATCH
    explained += versionCounts.STATE_CHANGED
    total += versionTotal
    if (versionCounts.MATCH < minMatchesPerVersion) {
        enoughMatches = false
    }
    print(
        `summary v${version} total=${versionTotal} ${outcomes.map((outcome) => `${outcome}=${versionCounts[outcome]}`).join(" ")}`
    )
}
print(
    `transactions=${txs.length} unsupported=${unsupportedTxs} failed=${failedTxs}`
)

const passed =
    matched + explained === total &&
    unsupportedTxs === 0 &&
    failedTxs === 0 &&
    enoughMatches
// Exit only after the final line is flushed, so a pipe never loses it.
process.stdout.write(
    `CROSS_CHECK_DONE matched=${matched} explained=${explained} total=${total}\n`,
    () => process.exit(passed ? 0 : 1)
)
