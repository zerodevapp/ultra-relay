import type { UserOperation09 } from "@alto/types"
import { type Hex, getAddress } from "viem"
import {
    entryPoint07Address,
    entryPoint08Address,
    entryPoint09Address
} from "viem/account-abstraction"
import { describe, expect, test, vi } from "vitest"
import { RpcHandler } from "./rpcHandler"

// Importing RpcHandler reaches utils/logger, which builds a Logtail
// transport at module load when BETTER_STACK_TOKEN is set.
vi.hoisted(() => {
    process.env.BETTER_STACK_TOKEN = ""
})

// validateUserOpFields reads no handler state, so a bare instance is enough.
const rpcHandler = Object.create(RpcHandler.prototype) as RpcHandler

// A 0.9 userOp with a paymaster, as the RPC schema would parse it.
const userOp: UserOperation09 = {
    sender: getAddress("0x1111111111111111111111111111111111111111"),
    nonce: 0n,
    factory: null,
    factoryData: null,
    callData: "0x",
    callGasLimit: 100_000n,
    verificationGasLimit: 200_000n,
    preVerificationGas: 50_000n,
    maxFeePerGas: 10n,
    maxPriorityFeePerGas: 2n,
    paymaster: getAddress("0x3333333333333333333333333333333333333333"),
    paymasterVerificationGasLimit: 30_000n,
    paymasterPostOpGasLimit: 20_000n,
    paymasterData: "0xdeadbeef",
    paymasterSignature: null,
    signature: "0x"
}

const paymasterSignature65: Hex = `0x${"ab".repeat(65)}`

describe("validateUserOpFields", () => {
    describe("paymaster signature placeholder (upstream #663)", () => {
        const withPlaceholder = {
            ...userOp,
            paymasterData: "0xdeadbeef22e325a297439656" as Hex
        }

        test("rejects the magic at the end of a 0.9 userOp's paymasterData", () => {
            expect(
                rpcHandler.validateUserOpFields({
                    userOp: withPlaceholder,
                    entryPoint: entryPoint09Address,
                    isEstimation: false
                })
            ).toEqual([
                false,
                "paymasterData incorrectly contains PAYMASTER_SIG_MAGIC signature placeholder. The actual paymaster signature must be included in userOp.paymasterSignature instead."
            ])
        })

        // Paymasters return stub data with the signature suffix already
        // packed into paymasterData, so estimation must accept it.
        test("skips the placeholder check during estimation", () => {
            expect(
                rpcHandler.validateUserOpFields({
                    userOp: withPlaceholder,
                    entryPoint: entryPoint09Address,
                    isEstimation: true
                })
            ).toEqual([true, ""])
        })

        test("accepts a 0.9 userOp with a separate paymasterSignature", () => {
            expect(
                rpcHandler.validateUserOpFields({
                    userOp: {
                        ...userOp,
                        paymasterSignature: paymasterSignature65
                    },
                    entryPoint: entryPoint09Address
                })
            ).toEqual([true, ""])
        })
    })

    // Spec D14: viem packs paymasterSignature for any version, so on 0.7 or
    // 0.8 our hash and the EntryPoint's would disagree.
    describe("paymasterSignature before EntryPoint 0.9 (spec D14)", () => {
        const cases = [
            { version: "0.7", entryPoint: entryPoint07Address },
            { version: "0.8", entryPoint: entryPoint08Address }
        ].flatMap(({ version, entryPoint }) =>
            [false, true].flatMap((isEstimation) =>
                [paymasterSignature65, "0x" as Hex].map(
                    (paymasterSignature) => ({
                        version,
                        entryPoint,
                        isEstimation,
                        paymasterSignature
                    })
                )
            )
        )

        test.each(cases)(
            "rejects paymasterSignature $paymasterSignature on $version (isEstimation: $isEstimation)",
            ({ entryPoint, isEstimation, paymasterSignature }) => {
                expect(
                    rpcHandler.validateUserOpFields({
                        userOp: { ...userOp, paymasterSignature },
                        entryPoint,
                        isEstimation
                    })
                ).toEqual([
                    false,
                    "paymasterSignature is only supported on EntryPoint 0.9"
                ])
            }
        )

        test("accepts a 0.8 userOp without paymasterSignature", () => {
            const { paymasterSignature: _, ...userOp08 } = userOp

            expect(
                rpcHandler.validateUserOpFields({
                    userOp: userOp08,
                    entryPoint: entryPoint08Address
                })
            ).toEqual([true, ""])
            expect(
                rpcHandler.validateUserOpFields({
                    userOp,
                    entryPoint: entryPoint08Address
                })
            ).toEqual([true, ""])
        })
    })
})
