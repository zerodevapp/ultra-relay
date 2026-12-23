import type { GasPriceManager } from "@alto/handlers"
import type { UserOperation } from "@alto/types"
import { type Address, toHex } from "viem"
import { describe, expect, test, vi } from "vitest"
import type { AltoConfig } from "../../../createConfig"
import { encodeUserOp } from "./encodeUserOp"
import { calcExecutionPvgComponent, calcL2PvgComponent } from "./index"

// The calculator reaches utils/logger, which builds a Logtail transport at
// module load when BETTER_STACK_TOKEN is set.
vi.hoisted(() => {
    process.env.BETTER_STACK_TOKEN = ""
})

const off = {
    supportsEip7976: false,
    transactionGasStipend: 21_000n,
    calldataZeroByteGas: 4n,
    calldataNonZeroByteGas: 16n,
    eip7623FloorPerTokenGas: 10n,
    eip7623TokensPerNonzeroByte: 4n,
    eip7976FloorPerTokenGas: 16n,
    eip7976FloorPerByteGas: 64n,
    v6CallGasLimitMultiplier: 100n,
    v6VerificationGasLimitMultiplier: 100n,
    v7CallGasLimitMultiplier: 100n,
    v7PaymasterPostOpGasLimitMultiplier: 100n
} as unknown as AltoConfig
const eip7976 = { ...off, supportsEip7976: true } as AltoConfig

const sender: Address = "0x1111111111111111111111111111111111111111"

// 20,000 zero bytes of callData and almost no execution gas, so the calldata
// floor sets the quote.
const bigOp: UserOperation = {
    sender,
    nonce: 1n,
    initCode: "0x",
    callData: toHex(new Uint8Array(20_000)),
    callGasLimit: 10_000n,
    verificationGasLimit: 10_000n,
    preVerificationGas: 60_000n,
    maxFeePerGas: 1_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    paymasterAndData: "0x",
    signature: "0x"
}

const quote = ({
    config,
    userOp = bigOp,
    supportsEip7623 = false
}: {
    config: AltoConfig
    userOp?: UserOperation
    supportsEip7623?: boolean
}) => calcExecutionPvgComponent({ userOp, supportsEip7623, config })

describe("calcExecutionPvgComponent with EIP-7976", () => {
    const encoded = encodeUserOp(bigOp)
    const nonZeroBytes = BigInt(encoded.filter((byte) => byte !== 0).length)
    const tokens = BigInt(encoded.length) + 3n * nonZeroBytes

    // 10% of the call and verification gas limits.
    const usedGas = 2_000n

    test("charges 64 gas for every byte", () => {
        expect(encoded.length).toBe(20_576)
        expect(quote({ config: eip7976 })).toBe(1_335_864n)
        expect(21_000n + 64n * 20_576n - usedGas).toBe(1_335_864n)
    })

    test("wins over EIP-7623 when both are on", () => {
        expect(quote({ config: eip7976, supportsEip7623: true })).toBe(
            1_335_864n
        )
    })

    test("keeps the EIP-7623 quote with the flag off", () => {
        expect(quote({ config: off, supportsEip7623: true })).toBe(
            21_000n + 10n * tokens - usedGas
        )
    })

    test("keeps the ordinary quote with both flags off", () => {
        // Stipend, fixed overhead, per userOp, and 9.2 gas per callData word.
        expect(quote({ config: off })).toBe(
            4n * tokens + 21_000n + 21_000n + 18_300n + 5_750n
        )
    })

    test("does not change a quote above the calldata floor", () => {
        const userOp = { ...bigOp, callData: "0x", callGasLimit: 900_000n }

        expect(
            quote({ config: eip7976, userOp: userOp as UserOperation })
        ).toBe(quote({ config: off, userOp: userOp as UserOperation }))
    })
})

describe("calcL2PvgComponent on Abstract", () => {
    const l2Component = (config: AltoConfig) =>
        calcL2PvgComponent({
            config: {
                ...config,
                chainType: "abstract",
                publicClient: { chain: { id: 2741 } }
            } as unknown as AltoConfig,
            userOp: bigOp,
            entryPoint: "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789",
            gasPriceManager: {
                getBaseFee: async () => 1_000_000_000n,
                abstractManager: {
                    getMinPubdataPrice: async () => 20_000_000_000n
                }
            } as unknown as GasPriceManager,
            validate: true
        })

    // Its formula multiplies the base cost by eight.
    test("ignores the Glamsterdam flags", async () => {
        expect(await l2Component(eip7976)).toBe(await l2Component(off))
    })
})
