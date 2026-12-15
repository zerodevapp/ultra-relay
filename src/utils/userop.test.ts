import { readFileSync } from "node:fs"
import { type UserOperation07, userOperationSchema } from "@alto/types"
import { type Address, getAddress } from "viem"
import {
    entryPoint09Address,
    getUserOperationHash,
    toPackedUserOperation
} from "viem/account-abstraction"
import { describe, expect, it, test } from "vitest"
import { minBigInt } from "./bigInt"
import {
    getRequiredPrefund,
    getUserOpHash,
    toPackedUserOp,
    toUnpackedUserOp
} from "./userop"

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
