import { readFileSync } from "node:fs"
import {
    type UserOperation,
    type UserOperation07,
    type UserOperation09,
    userOperationSchema
} from "@alto/types"
import { type Address, type Hex, getAddress, size } from "viem"
import {
    entryPoint07Address,
    entryPoint08Address,
    entryPoint09Address,
    getUserOperationHash,
    toPackedUserOperation
} from "viem/account-abstraction"
import { describe, expect, it, test, vi } from "vitest"
import { encodeHandleOpsCalldata } from "../executor/utils"
import { minBigInt } from "./bigInt"
import {
    dropNullPaymasterSignature,
    getRequiredPrefund,
    getUserOpHash,
    hasPaymaster,
    splitPaymasterSignature09,
    toPackedUserOp,
    toUnpackedUserOp,
    validatePaymasterSignature
} from "./userop"

// Importing executor/utils reaches utils/logger, which builds a Logtail
// transport at module load when BETTER_STACK_TOKEN is set.
vi.hoisted(() => {
    process.env.BETTER_STACK_TOKEN = ""
})

const v07Base = {
    sender: "0x0000000000000000000000000000000000000001",
    nonce: 0n,
    factory: null,
    factoryData: null,
    callData: "0x",
    callGasLimit: 100_000n,
    verificationGasLimit: 200_000n,
    preVerificationGas: 50_000n,
    maxFeePerGas: 10n,
    maxPriorityFeePerGas: 10n,
    paymaster: null,
    paymasterVerificationGasLimit: null,
    paymasterPostOpGasLimit: null,
    paymasterData: null,
    signature: "0x"
} as any

const v06Base = {
    sender: "0x0000000000000000000000000000000000000001",
    nonce: 0n,
    initCode: "0x",
    callData: "0x",
    callGasLimit: 100_000n,
    verificationGasLimit: 200_000n,
    preVerificationGas: 50_000n,
    maxFeePerGas: 10n,
    maxPriorityFeePerGas: 10n,
    paymasterAndData: "0x",
    signature: "0x"
} as any

describe("getRequiredPrefund", () => {
    it("is zero for a sponsored (zero-fee) op", () => {
        expect(getRequiredPrefund({ ...v07Base, maxFeePerGas: 0n })).toBe(0n)
    })

    it("sums every billable v0.7 gas limit", () => {
        // (100k + 200k + 50k) * 10
        expect(getRequiredPrefund(v07Base)).toBe(3_500_000n)
    })

    it("includes v0.7 paymaster gas limits", () => {
        const op = {
            ...v07Base,
            paymaster: "0x0000000000000000000000000000000000000002",
            paymasterVerificationGasLimit: 30_000n,
            paymasterPostOpGasLimit: 20_000n
        }
        // (100k + 200k + 30k + 20k + 50k) * 10
        expect(getRequiredPrefund(op)).toBe(4_000_000n)
    })

    it("ignores paymaster gas limits when no paymaster is set", () => {
        // Packing drops these limits when paymaster is null, so the EntryPoint
        // never bills them and they must not raise the ceiling.
        const op = {
            ...v07Base,
            paymaster: null,
            paymasterVerificationGasLimit: 10n ** 12n,
            paymasterPostOpGasLimit: 10n ** 12n
        }

        expect(getRequiredPrefund(op)).toBe(getRequiredPrefund(v07Base))
    })

    it("applies the v0.6 x3 verification multiplier only with a paymaster", () => {
        // no paymaster: (100k + 200k + 50k) * 10
        expect(getRequiredPrefund(v06Base)).toBe(3_500_000n)

        const withPaymaster = {
            ...v06Base,
            paymasterAndData: "0x0000000000000000000000000000000000000002"
        }
        // (100k + 200k*3 + 50k) * 10
        expect(getRequiredPrefund(withPaymaster)).toBe(7_500_000n)
    })

    it("bounds a payload transfer to the executor wallet", () => {
        const balanceChange = 300n * 10n ** 18n
        const bound = getRequiredPrefund({ ...v07Base, maxFeePerGas: 0n })

        expect(bound < balanceChange).toBe(true)
        expect(bound).toBe(0n)
    })

    it("clamps a mixed bundle to the fee-paying ops' bound only", () => {
        // What the executor prices off: min(balanceChange, summed prefund).
        const bundle = [v07Base, { ...v07Base, maxFeePerGas: 0n }]
        const balanceChange = 300n * 10n ** 18n

        const maxPossibleRefund = bundle.reduce(
            (acc, userOp) => acc + getRequiredPrefund(userOp),
            0n
        )

        expect(maxPossibleRefund).toBe(3_500_000n)
        expect(minBigInt(balanceChange, maxPossibleRefund)).toBe(3_500_000n)
    })
})

describe("hasPaymaster", () => {
    const paymaster = "0x0000000000000000000000000000000000000002"

    it.each([
        { paymasterAndData: "0x", expected: false },
        { paymasterAndData: paymaster, expected: true }
    ])(
        "is $expected for v0.6 paymasterAndData $paymasterAndData",
        ({ paymasterAndData, expected }) => {
            expect(hasPaymaster({ ...v06Base, paymasterAndData })).toBe(
                expected
            )
        }
    )

    it.each([
        { value: undefined, expected: false },
        { value: null, expected: false },
        { value: "0x", expected: false },
        { value: paymaster, expected: true }
    ])("is $expected for v0.7 paymaster $value", ({ value, expected }) => {
        expect(hasPaymaster({ ...v07Base, paymaster: value })).toBe(expected)
    })
})

describe("getUserOpHash", () => {
    // An authorization may name its delegate as `address` or `contractAddress`
    // (both accepted by the schema); the hash must not depend on which.
    test("eip7702Auth with contractAddress hashes like address", () => {
        const fixture: {
            entries: {
                id: string
                entryPoint: Address
                chainId: number
                userOp: Record<string, unknown>
            }[]
        } = JSON.parse(
            readFileSync(
                new URL("./__fixtures__/userOpHashing.json", import.meta.url),
                "utf8"
            )
        )
        const entry = fixture.entries.find(
            (candidate) => candidate.id === "v08-7702-short-data-auth"
        )
        if (!entry) {
            throw new Error("fixture entry v08-7702-short-data-auth missing")
        }
        const { address, ...authorization } = entry.userOp.eip7702Auth as {
            address: Address
        }
        const withAddress = userOperationSchema.parse(entry.userOp)
        const withContractAddress = userOperationSchema.parse({
            ...entry.userOp,
            eip7702Auth: { ...authorization, contractAddress: address }
        })
        expect(withContractAddress.eip7702Auth).toHaveProperty(
            "contractAddress",
            address
        )
        expect(withContractAddress.eip7702Auth).not.toHaveProperty("address")

        const hash = (userOp: typeof withAddress) =>
            getUserOpHash({
                userOp,
                entryPointAddress: entry.entryPoint,
                chainId: entry.chainId
            })
        expect(hash(withContractAddress)).toBe(hash(withAddress))
    })

    // A 0.9 userOp may omit paymasterSignature or send it as null; either way
    // our hash and packing must equal viem's for a userOp without one.
    test("0.9 userOp without paymasterSignature hashes and packs like viem", () => {
        const chainId = 31337
        const viemUserOp = {
            sender: getAddress("0x1111111111111111111111111111111111111111"),
            nonce: 5n,
            factory: getAddress("0x2222222222222222222222222222222222222222"),
            factoryData: "0xabcd",
            callData: "0x1234",
            callGasLimit: 100_000n,
            verificationGasLimit: 200_000n,
            preVerificationGas: 50_000n,
            maxFeePerGas: 10n,
            maxPriorityFeePerGas: 2n,
            paymaster: getAddress("0x3333333333333333333333333333333333333333"),
            paymasterVerificationGasLimit: 30_000n,
            paymasterPostOpGasLimit: 20_000n,
            paymasterData: "0xdeadbeef",
            signature: "0x5678"
        } as const
        const rpcUserOp = {
            sender: "0x1111111111111111111111111111111111111111",
            nonce: "0x5",
            factory: "0x2222222222222222222222222222222222222222",
            factoryData: "0xabcd",
            callData: "0x1234",
            callGasLimit: "0x186a0",
            verificationGasLimit: "0x30d40",
            preVerificationGas: "0xc350",
            maxFeePerGas: "0xa",
            maxPriorityFeePerGas: "0x2",
            paymaster: "0x3333333333333333333333333333333333333333",
            paymasterVerificationGasLimit: "0x7530",
            paymasterPostOpGasLimit: "0x4e20",
            paymasterData: "0xdeadbeef",
            signature: "0x5678"
        }

        const expectedHash = getUserOperationHash({
            chainId,
            entryPointAddress: entryPoint09Address,
            entryPointVersion: "0.9",
            userOperation: viemUserOp
        })
        const expectedPacked = toPackedUserOperation(viemUserOp)

        for (const userOp of [
            userOperationSchema.parse(rpcUserOp),
            userOperationSchema.parse({
                ...rpcUserOp,
                paymasterSignature: null
            })
        ]) {
            expect(
                getUserOpHash({
                    userOp,
                    entryPointAddress: entryPoint09Address,
                    chainId
                })
            ).toBe(expectedHash)
            expect(toPackedUserOp(userOp as UserOperation07)).toEqual(
                expectedPacked
            )
        }
    })
})

describe("toUnpackedUserOp", () => {
    const packedBase = {
        sender: getAddress("0x1111111111111111111111111111111111111111"),
        nonce: 0n,
        callData: "0x",
        accountGasLimits: `0x${"00".repeat(32)}`,
        preVerificationGas: 0n,
        gasFees: `0x${"00".repeat(32)}`,
        paymasterAndData: "0x",
        signature: "0x"
    } as const

    // Upstream #741 packs a short-form 0x7702 userOp without factoryData as
    // the 2-byte initCode 0x7702; unpacking it must give the marker back.
    test("2-byte 0x7702 initCode unpacks to factory 0x7702", () => {
        const userOp = toUnpackedUserOp({ ...packedBase, initCode: "0x7702" })

        expect(userOp.factory).toBe("0x7702")
        expect(userOp.factoryData).toBeNull()
    })

    test("0x7702 with a short non-zero suffix is not the marker", () => {
        expect(() =>
            toUnpackedUserOp({ ...packedBase, initCode: "0x7702ff" })
        ).toThrow()
    })
})

// A 0.9 userOp with a paymaster, as the RPC schema would parse it.
const v09WithPaymaster: UserOperation09 = {
    sender: getAddress("0x1111111111111111111111111111111111111111"),
    nonce: 5n,
    factory: null,
    factoryData: null,
    callData: "0x1234",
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
    signature: "0x5678"
}

const paymasterSignature65: Hex = `0x${"ab".repeat(65)}`

describe("encodeHandleOpsCalldata", () => {
    // The bundle byte cap measures this calldata, so the 0.9 suffix must be
    // in it: 65 signature bytes + 2 length bytes + 8 magic bytes grow
    // paymasterAndData from 52 to 127 bytes, two 32-byte ABI words to four.
    test("handleOps calldata carries the paymasterSignature", () => {
        const beneficiary = getAddress(
            "0x2222222222222222222222222222222222222222"
        )
        const calldata = (paymasterSignature: Hex | null) =>
            encodeHandleOpsCalldata({
                userOps: [
                    {
                        ...v09WithPaymaster,
                        paymasterData: "0x",
                        paymasterSignature
                    }
                ],
                beneficiary
            })

        expect(size(calldata(paymasterSignature65))).toBe(
            size(calldata(null)) + 64
        )
    })
})

describe("splitPaymasterSignature09", () => {
    const roundTrip = (userOp: UserOperation07 | UserOperation09) =>
        splitPaymasterSignature09(
            toUnpackedUserOp(toPackedUserOp(userOp)).paymasterData
        )

    test("inverts toPackedUserOp for a 0.9 userOp with a signature", () => {
        expect(
            roundTrip({
                ...v09WithPaymaster,
                paymasterSignature: paymasterSignature65
            })
        ).toEqual({
            paymasterData: "0xdeadbeef",
            paymasterSignature: paymasterSignature65
        })
    })

    test("gives null paymasterData when only the signature follows the gas limits", () => {
        expect(
            roundTrip({
                ...v09WithPaymaster,
                paymasterData: null,
                paymasterSignature: paymasterSignature65
            })
        ).toEqual({
            paymasterData: null,
            paymasterSignature: paymasterSignature65
        })
    })

    test("inverts toPackedUserOp for a 0.9 userOp without a signature", () => {
        expect(roundTrip(v09WithPaymaster)).toEqual({
            paymasterData: "0xdeadbeef",
            paymasterSignature: null
        })
    })

    test("leaves 0.8-style paymasterData without the magic unchanged", () => {
        const { paymasterSignature: _, ...v08WithPaymaster } = v09WithPaymaster

        expect(roundTrip(v08WithPaymaster)).toEqual({
            paymasterData: "0xdeadbeef",
            paymasterSignature: null
        })
        expect(splitPaymasterSignature09(null)).toEqual({
            paymasterData: null,
            paymasterSignature: null
        })
    })

    test("leaves the data unchanged when the length does not fit", () => {
        // Claims a 0x0005-byte signature, but only 4 bytes precede the suffix.
        const paymasterData: Hex = "0xdeadbeef000522e325a297439656"

        expect(splitPaymasterSignature09(paymasterData)).toEqual({
            paymasterData,
            paymasterSignature: null
        })
    })

    // The EntryPoint reads a zero length as "no signature" and keeps the
    // suffix in the signed paymasterData (UserOperationLib.sol
    // getSignedPaymasterData), so the lookup must too.
    test("leaves a zero-length suffix in paymasterData, as the EntryPoint does", () => {
        const paymasterData: Hex = "0xdeadbeef000022e325a297439656"

        expect(splitPaymasterSignature09(paymasterData)).toEqual({
            paymasterData,
            paymasterSignature: null
        })
    })
})

describe("validatePaymasterSignature", () => {
    const placeholderError =
        "paymasterData incorrectly contains PAYMASTER_SIG_MAGIC signature placeholder. The actual paymaster signature must be included in userOp.paymasterSignature instead."

    const withPaymasterData = (paymasterData: Hex | null) => ({
        ...v09WithPaymaster,
        paymasterData
    })

    test("rejects a 0.9 userOp whose paymasterData ends with the magic", () => {
        expect(
            validatePaymasterSignature({
                userOp: withPaymasterData("0xdeadbeef22e325a297439656"),
                entryPoint: entryPoint09Address
            })
        ).toBe(placeholderError)
    })

    // Spec D15: hex case carries no meaning, so an upper-case magic is the
    // same placeholder.
    test("rejects the magic in upper case", () => {
        expect(
            validatePaymasterSignature({
                userOp: withPaymasterData("0xdeadbeef22E325A297439656"),
                entryPoint: entryPoint09Address
            })
        ).toBe(placeholderError)
    })

    test("ignores the same data on EntryPoint 0.8", () => {
        expect(
            validatePaymasterSignature({
                userOp: withPaymasterData("0xdeadbeef22e325a297439656"),
                entryPoint: entryPoint08Address
            })
        ).toBeNull()
    })

    test("accepts a 0.9 userOp with empty paymasterData", () => {
        for (const paymasterData of [null, "0x"] as const) {
            expect(
                validatePaymasterSignature({
                    userOp: withPaymasterData(paymasterData),
                    entryPoint: entryPoint09Address
                })
            ).toBeNull()
        }
    })

    test("accepts paymasterData shorter than the magic", () => {
        expect(
            validatePaymasterSignature({
                userOp: withPaymasterData("0x22e325a2974396"),
                entryPoint: entryPoint09Address
            })
        ).toBeNull()
    })
})

describe("dropNullPaymasterSignature", () => {
    const rpcUserOp = {
        sender: "0x1111111111111111111111111111111111111111",
        nonce: "0x5",
        callData: "0x1234",
        callGasLimit: "0x186a0",
        verificationGasLimit: "0x30d40",
        preVerificationGas: "0xc350",
        maxFeePerGas: "0xa",
        maxPriorityFeePerGas: "0x2",
        paymaster: "0x3333333333333333333333333333333333333333",
        paymasterVerificationGasLimit: "0x7530",
        paymasterPostOpGasLimit: "0x4e20",
        paymasterData: "0xdeadbeef",
        paymasterSignature: null,
        signature: "0x5678"
    }
    const parse = () => Object.freeze(userOperationSchema.parse(rpcUserOp))
    const hash = (userOp: UserOperation, entryPoint: Address) =>
        getUserOpHash({ userOp, entryPointAddress: entryPoint, chainId: 1 })
    const stringify = (userOp: UserOperation) =>
        JSON.stringify(userOp, (_k, v) =>
            typeof v === "bigint" ? v.toString() : v
        )

    test.each([
        { name: "0.7", entryPoint: entryPoint07Address },
        { name: "0.8", entryPoint: entryPoint08Address }
    ])(
        "returns a copy without the key on $name, hash unchanged",
        ({ entryPoint }) => {
            const userOp = parse()
            const result = dropNullPaymasterSignature({ userOp, entryPoint })
            expect("paymasterSignature" in result).toBe(false)
            expect(stringify(result)).not.toContain("paymasterSignature")
            expect(hash(result, entryPoint)).toBe(hash(userOp, entryPoint))
            // the input is left alone
            expect("paymasterSignature" in userOp).toBe(true)
        }
    )

    test("keeps a 0.9 userOp unchanged", () => {
        const userOp = parse()
        const result = dropNullPaymasterSignature({
            userOp,
            entryPoint: entryPoint09Address
        })
        expect(result).toBe(userOp)
        expect(result).toHaveProperty("paymasterSignature", null)
    })

    test("keeps a non-null signature (rejected later by D14)", () => {
        const userOp = Object.freeze(
            userOperationSchema.parse({
                ...rpcUserOp,
                paymasterSignature: `0x${"ab".repeat(65)}`
            })
        )
        expect(
            dropNullPaymasterSignature({
                userOp,
                entryPoint: entryPoint08Address
            })
        ).toBe(userOp)
    })
})
