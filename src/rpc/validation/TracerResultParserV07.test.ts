import type { UserOperation07 } from "@alto/types"
import {
    entryPoint07Address,
    entryPoint08Address,
    entryPoint09Address
} from "viem/account-abstraction"
import { describe, expect, test, vi } from "vitest"
import { getBannedOpCodes } from "./TracerResultParserV07"

// Importing TracerResultParserV07 reaches utils/logger, which builds a
// Logtail transport at module load when BETTER_STACK_TOKEN is set.
vi.hoisted(() => {
    process.env.BETTER_STACK_TOKEN = ""
})

const userOp: UserOperation07 = {
    sender: "0x1111111111111111111111111111111111111111",
    nonce: 0n,
    factory: null,
    factoryData: null,
    callData: "0x",
    callGasLimit: 100_000n,
    verificationGasLimit: 100_000n,
    preVerificationGas: 50_000n,
    maxFeePerGas: 1n,
    maxPriorityFeePerGas: 1n,
    paymaster: null,
    paymasterVerificationGasLimit: null,
    paymasterPostOpGasLimit: null,
    paymasterData: null,
    signature: "0x"
}

describe("getBannedOpCodes", () => {
    test("0.9 bans the same opcodes as 0.8", () => {
        const v08 = getBannedOpCodes({
            userOp,
            entryPointAddress: entryPoint08Address
        })
        const v09 = getBannedOpCodes({
            userOp,
            entryPointAddress: entryPoint09Address
        })

        expect(v09).toEqual(v08)
        expect(v09.has("BLOBHASH")).toBe(true)
        expect(v09.has("BLOBBASEFEE")).toBe(true)
        expect(v09.has("PREVRANDAO")).toBe(false)
    })

    test("0.7 keeps its own set", () => {
        const v07 = getBannedOpCodes({
            userOp,
            entryPointAddress: entryPoint07Address
        })

        expect(v07).toEqual(
            new Set([
                "GASPRICE",
                "GASLIMIT",
                "DIFFICULTY",
                "TIMESTAMP",
                "BASEFEE",
                "BLOCKHASH",
                "NUMBER",
                "ORIGIN",
                "GAS",
                "COINBASE",
                "SELFDESTRUCT",
                "RANDOM",
                "PREVRANDAO",
                "INVALID",
                "SELFBALANCE",
                "BALANCE"
            ])
        )
    })
})
