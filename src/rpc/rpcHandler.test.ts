import { readFileSync } from "node:fs"
import {
    type UserOperation07,
    type UserOperation09,
    userOperationSchema
} from "@alto/types"
import { type Address, type Hex, getAddress } from "viem"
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

const hashingFixture: {
    entries: {
        id: string
        entryPoint: Address
        userOp: Record<string, unknown>
    }[]
} = JSON.parse(
    readFileSync(
        new URL("../utils/__fixtures__/userOpHashing.json", import.meta.url),
        "utf8"
    )
)

// A hashing fixture entry's userOp, as the RPC schema would parse it.
const getFixtureEntry = (id: string) => {
    const entry = hashingFixture.entries.find(
        (candidate) => candidate.id === id
    )
    if (!entry) {
        throw new Error(`hashing fixture entry ${id} missing`)
    }
    return {
        entryPoint: entry.entryPoint,
        userOp: userOperationSchema.parse(entry.userOp) as UserOperation07
    }
}

describe("validateUserOpFields", () => {
    // The hashing fixture marks this entry "rejected": an already-delegated
    // sender with the 0x7702 marker and no eip7702Auth would be hashed with
    // the bare marker, while the EntryPoint hashes its real delegate.
    describe("0x7702 factory without eip7702Auth (upstream #712)", () => {
        const delegated = getFixtureEntry("v08-7702-short-no-auth-delegated")
        const withAuth = getFixtureEntry("v08-7702-short-no-data-auth")
        const factories = [
            "0x7702",
            "0x7702000000000000000000000000000000000000"
        ] as const
        const cases = factories.flatMap((factory) =>
            [false, true].map((isEstimation) => ({ factory, isEstimation }))
        )

        test.each(cases)(
            "rejects factory $factory (isEstimation: $isEstimation)",
            ({ factory, isEstimation }) => {
                expect(
                    rpcHandler.validateUserOpFields({
                        userOp: { ...delegated.userOp, factory },
                        entryPoint: delegated.entryPoint,
                        isEstimation
                    })
                ).toEqual([
                    false,
                    "Invalid EIP-7702 userOperation: factory is 0x7702 but eip7702Auth is not provided."
                ])
            }
        )

        test.each(cases)(
            "accepts factory $factory with an eip7702Auth (isEstimation: $isEstimation)",
            ({ factory, isEstimation }) => {
                expect(
                    rpcHandler.validateUserOpFields({
                        userOp: { ...withAuth.userOp, factory },
                        entryPoint: withAuth.entryPoint,
                        isEstimation
                    })
                ).toEqual([true, ""])
            }
        )
    })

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

    // viem treats "0x" as a present signature and hashes only the magic; the
    // 0.9 EntryPoint reads length 0 as no signature and hashes the whole
    // paymasterAndData, so our hash and the on-chain one would disagree.
    describe("empty paymasterSignature on EntryPoint 0.9", () => {
        test.each([false, true])(
            "rejects paymasterSignature 0x (isEstimation: %s)",
            (isEstimation) => {
                expect(
                    rpcHandler.validateUserOpFields({
                        userOp: { ...userOp, paymasterSignature: "0x" },
                        entryPoint: entryPoint09Address,
                        isEstimation
                    })
                ).toEqual([
                    false,
                    "paymasterSignature must be non-empty or omitted"
                ])
            }
        )

        test.each([false, true])(
            "accepts an omitted or non-empty paymasterSignature (isEstimation: %s)",
            (isEstimation) => {
                const { paymasterSignature: _, ...omitted } = userOp

                for (const candidate of [
                    omitted,
                    userOp,
                    { ...userOp, paymasterSignature: paymasterSignature65 }
                ]) {
                    expect(
                        rpcHandler.validateUserOpFields({
                            userOp: candidate,
                            entryPoint: entryPoint09Address,
                            isEstimation
                        })
                    ).toEqual([true, ""])
                }
            }
        )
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
