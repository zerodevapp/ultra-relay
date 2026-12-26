import { type Hex, size } from "viem"
import {
    type EntryPointVersion,
    entryPoint06Address,
    entryPoint07Address,
    entryPoint08Address,
    entryPoint09Address
} from "viem/account-abstraction"
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest"
import { startAltoWithFlags } from "../src/utils/altoInstance.js"
import { startAmsterdamChain } from "../src/utils/amsterdamChain.js"
import {
    beforeEachCleanUp,
    getPublicClient,
    getSmartAccountClient
} from "../src/utils/index.js"

// EIP-7976: 16 gas per token, every calldata byte counts as 4 tokens
const EIP7976_FLOOR_PER_BYTE_GAS = 64n
// EIP-2780: base cost + cold recipient for a zero-value call
const TRANSACTION_GAS_STIPEND = 15_000n

const TO_ADDRESS = "0x23B608675a2B2fB1890d3ABBd85c5775c51691d5"
// Calldata-heavy calls so the EIP-7976 calldata floor dominates the standard cost
const CALLDATA: Hex = `0x${"00".repeat(1000)}${"ff".repeat(1000)}`
const LARGE_CALLDATA: Hex = `0x${"00".repeat(20_000)}`

let chain: Awaited<ReturnType<typeof startAmsterdamChain>>
let flaggedAlto: Awaited<ReturnType<typeof startAltoWithFlags>>

beforeAll(async () => {
    chain = await startAmsterdamChain()
    flaggedAlto = await startAltoWithFlags({
        anvilRpc: chain.anvilRpc,
        flags: {
            "supports-eip7976": true,
            "supports-eip2780": true,
            // Amsterdam anvil charges EIP-8037 state gas
            "supports-eip8037": true,
            "transaction-gas-stipend": TRANSACTION_GAS_STIPEND.toString(),
            // diverges from upstream #780: also sets the two simulation flags
            // that glamsterdam-enabled sets. Without the fixed limit the
            // simulations undercount gas and no userOp lands, see ADR 0009
            "fixed-gas-limit-for-estimation": "16777216",
            "split-simulation-calls": true,
            // diverges from upstream #780: no retry, because it raises a
            // gasLimit that is below the calldata floor and so hides it, see
            // ADR 0009
            "send-handle-ops-retry-count": 1
        }
    })
}, 120_000)

afterAll(async () => {
    await flaggedAlto?.stop()
    await chain?.stop()
})

describe.each([
    {
        entryPoint: entryPoint06Address,
        entryPointVersion: "0.6" as EntryPointVersion
    },
    {
        entryPoint: entryPoint07Address,
        entryPointVersion: "0.7" as EntryPointVersion
    },
    {
        entryPoint: entryPoint08Address,
        entryPointVersion: "0.8" as EntryPointVersion
    },
    {
        entryPoint: entryPoint09Address,
        entryPointVersion: "0.9" as EntryPointVersion
    }
])(
    "$entryPointVersion on Amsterdam with supports-eip7976",
    ({ entryPointVersion }) => {
        beforeEach(async () => {
            await beforeEachCleanUp({
                anvilRpc: chain.anvilRpc,
                altoRpc: flaggedAlto.altoRpc
            })
        })

        test.each([
            {
                name: "2 KB mixed callData",
                callData: CALLDATA,
                calldataFloorWins: false
            },
            {
                name: "20 KB zero callData",
                callData: LARGE_CALLDATA,
                calldataFloorWins: true
            }
        ])(
            "Bundle with $name is mined and PVG covers its gas",
            async ({ callData, calldataFloorWins }) => {
                const publicClient = getPublicClient(chain.anvilRpc)
                const smartAccountClient = await getSmartAccountClient({
                    entryPointVersion,
                    anvilRpc: chain.anvilRpc,
                    altoRpc: flaggedAlto.altoRpc
                })

                // diverges from upstream #780: deploy the account first.
                // Deploying it in the same bundle costs about as much as the
                // calldata floor of 20 KB, and more on 0.6, which would hide a
                // gasLimit that ignores the calldata floor, see ADR 0009
                if (calldataFloorWins) {
                    const deployHash =
                        await smartAccountClient.sendUserOperation({
                            calls: [{ to: TO_ADDRESS, data: "0x", value: 0n }]
                        })
                    await smartAccountClient.waitForUserOperationReceipt({
                        hash: deployHash,
                        timeout: 20_000
                    })
                }

                const hash = await smartAccountClient.sendUserOperation({
                    calls: [{ to: TO_ADDRESS, data: callData, value: 0n }]
                })
                const userOpReceipt =
                    await smartAccountClient.waitForUserOperationReceipt({
                        hash,
                        timeout: 20_000
                    })
                expect(userOpReceipt.success).toBe(true)

                const bundleTx = await publicClient.getTransaction({
                    hash: userOpReceipt.receipt.transactionHash
                })

                const calldataFloor =
                    TRANSACTION_GAS_STIPEND +
                    EIP7976_FLOOR_PER_BYTE_GAS * BigInt(size(bundleTx.input))

                // The chain rejects a tx whose gasLimit is below its calldata floor
                expect(bundleTx.gas).toBeGreaterThanOrEqual(calldataFloor)

                // The chain charges the higher of the calldata floor and the
                // standard cost, so here the calldata floor is the higher one
                if (calldataFloorWins) {
                    expect(userOpReceipt.receipt.gasUsed).toBe(calldataFloor)
                }

                // The userOp paid for at least the gas the bundle used on-chain
                expect(userOpReceipt.actualGasUsed).toBeGreaterThanOrEqual(
                    userOpReceipt.receipt.gasUsed
                )
            }
        )
    }
)
