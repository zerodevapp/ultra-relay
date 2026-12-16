import { entryPoint09Address } from "viem/account-abstraction"
import { describe, expect, test } from "vitest"
import { fromZodError } from "zod-validation-error"
import { estimateUserOperationGasSchema, userOperationSchema } from "./schemas"

const sender = "0x1111111111111111111111111111111111111111"
const paymaster = "0x3333333333333333333333333333333333333333"
const gas = {
    callGasLimit: "0x1",
    verificationGasLimit: "0x1",
    preVerificationGas: "0x1",
    maxFeePerGas: "0x1",
    maxPriorityFeePerGas: "0x1"
}

// RPC-shaped userOps, one per schema shape, with every byte field set.
const shapes = [
    {
        version: "0.6",
        userOp: {
            sender,
            nonce: "0x0",
            initCode: "0x",
            callData: "0x",
            ...gas,
            paymasterAndData: "0x",
            signature: "0x"
        },
        byteFields: ["initCode", "callData", "paymasterAndData", "signature"]
    },
    {
        version: "0.7",
        userOp: {
            sender,
            nonce: "0x0",
            factory: null,
            factoryData: "0x",
            callData: "0x",
            ...gas,
            paymaster,
            paymasterVerificationGasLimit: "0x1",
            paymasterPostOpGasLimit: "0x1",
            paymasterData: "0x",
            signature: "0x"
        },
        byteFields: ["factoryData", "callData", "paymasterData", "signature"]
    },
    {
        version: "0.8",
        userOp: {
            sender,
            nonce: "0x0",
            factory: "0x7702",
            factoryData: "0x",
            callData: "0x",
            ...gas,
            paymaster,
            paymasterVerificationGasLimit: "0x1",
            paymasterPostOpGasLimit: "0x1",
            paymasterData: "0x",
            signature: "0x"
        },
        byteFields: ["factoryData", "callData", "paymasterData", "signature"]
    },
    {
        version: "0.9",
        userOp: {
            sender,
            nonce: "0x0",
            factory: null,
            factoryData: "0x",
            callData: "0x",
            ...gas,
            paymaster,
            paymasterVerificationGasLimit: "0x1",
            paymasterPostOpGasLimit: "0x1",
            paymasterData: "0x",
            paymasterSignature: "0x",
            signature: "0x"
        },
        byteFields: [
            "factoryData",
            "callData",
            "paymasterData",
            "paymasterSignature",
            "signature"
        ]
    }
]

// Sends parse the full schema, estimation the partial one.
const parsers = [
    {
        schema: "send",
        parse: (userOp: Record<string, unknown>) =>
            userOperationSchema.safeParse(userOp)
    },
    {
        schema: "estimation",
        parse: (userOp: Record<string, unknown>) =>
            estimateUserOperationGasSchema.shape.params.safeParse([
                userOp,
                entryPoint09Address
            ])
    }
]

const cases = shapes.flatMap(({ version, userOp, byteFields }) =>
    byteFields.flatMap((field) =>
        parsers.map(({ schema, parse }) => ({
            version,
            field,
            schema,
            userOp,
            parse
        }))
    )
)

// viem hashes an odd digit count left-padded ("0xabc" as 0x0abc) while ABI
// encoding puts it on chain right-padded, so the local userOp hash would not
// match the EntryPoint's.
describe("userOp byte fields", () => {
    test.each(cases)(
        "$version $schema rejects an odd-length $field",
        ({ field, userOp, parse }) => {
            const result = parse({ ...userOp, [field]: "0xabc" })

            expect(result.success).toBe(false)
            if (!result.success) {
                // zod's union reports the first member that fails. Only the
                // 0.9 member knows paymasterSignature, so the 0.7 member's
                // strict-key error comes first, as for any bad value there.
                expect(fromZodError(result.error).message).toContain(
                    field === "paymasterSignature"
                        ? "Unrecognized key(s) in object: 'paymasterSignature'"
                        : "not valid hex bytes: odd number of hex digits"
                )
            }
        }
    )

    test.each(cases)(
        "$version $schema accepts an empty or even-length $field",
        ({ field, userOp, parse }) => {
            expect(parse({ ...userOp, [field]: "0x" }).success).toBe(true)
            expect(parse({ ...userOp, [field]: "0xabcd" }).success).toBe(true)
        }
    )

    // Number fields keep accepting a minimal-length quantity like "0x1".
    test("number fields still accept an odd-length quantity", () => {
        expect(
            userOperationSchema.safeParse({
                ...shapes[0].userOp,
                nonce: "0x1",
                callGasLimit: "0xabc"
            }).success
        ).toBe(true)
    })
})
