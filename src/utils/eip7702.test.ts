import { type UserOperation, userOperationSchema } from "@alto/types"
import { concat } from "viem"
import { describe, expect, test } from "vitest"
import { getEip7702DelegationOverrides } from "./eip7702"

const sender = "0x1111111111111111111111111111111111111111"
const firstDelegate = "0x2222222222222222222222222222222222222222"
const secondDelegate = "0x3333333333333333333333333333333333333333"

const userOpWithDelegate = ({
    delegate,
    nonce
}: {
    delegate: string
    nonce: string
}): UserOperation =>
    userOperationSchema.parse({
        sender,
        nonce,
        factory: "0x7702",
        factoryData: "0x",
        callData: "0x",
        callGasLimit: "0x1",
        verificationGasLimit: "0x1",
        preVerificationGas: "0x1",
        maxFeePerGas: "0x1",
        maxPriorityFeePerGas: "0x1",
        signature: "0x",
        eip7702Auth: {
            address: delegate,
            chainId: "0x1",
            nonce: "0x0",
            r: "0x01",
            s: "0x01",
            yParity: "0x0"
        }
    })

describe("getEip7702DelegationOverrides", () => {
    // viem rejects a state override that names one address twice, and #640
    // puts only the first authorization per sender on chain.
    test("two userOps from one 7702 sender give one override, the first delegate's", () => {
        const overrides = getEip7702DelegationOverrides([
            userOpWithDelegate({ delegate: firstDelegate, nonce: "0x0" }),
            userOpWithDelegate({ delegate: secondDelegate, nonce: "0x1" })
        ])

        expect(overrides).toEqual([
            {
                address: sender,
                code: concat(["0xef0100", firstDelegate])
            }
        ])
    })
})
