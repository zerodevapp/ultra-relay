import type { UserOpInfo, UserOperation } from "@alto/types"
import { scaleBigIntByPercent } from "@alto/utils"
import pino from "pino"
import { type Address, type Hex, toBytes, toHex } from "viem"
import { describe, expect, it, vi } from "vitest"
import type { AltoConfig } from "../createConfig"
import { addToMempoolIfValid } from "../rpc/methods/eth_sendUserOperation"
import type { RpcHandler } from "../rpc/rpcHandler"
import {
    calculateAA95GasFloor,
    encodeHandleOpsCalldata,
    getAuthorizationList,
    getAuthorizationListFromUserOps,
    getBundleGasLimit,
    getCalldataFloorGas,
    getEip7702AuthGas,
    getLocalBundleGasLimit,
    getRefundReserveGas
} from "./utils"

// The RPC method reaches utils/logger, which builds a Logtail transport at
// module load when BETTER_STACK_TOKEN is set.
vi.hoisted(() => {
    process.env.BETTER_STACK_TOKEN = ""
})

const senderA: Address = "0x00000000000000000000000000000000000000a1"
const senderB: Address = "0x00000000000000000000000000000000000000b2"
const senderC: Address = "0x00000000000000000000000000000000000000c3"

const makeUserOpInfo = ({
    sender,
    delegate,
    nonce
}: {
    sender: Address
    delegate: Address
    nonce: number
}): UserOpInfo =>
    ({
        userOp: {
            sender,
            eip7702Auth: {
                address: delegate,
                chainId: 1,
                nonce,
                r: "0x01" as Hex,
                s: "0x02" as Hex,
                v: 27n,
                yParity: 0
            }
        }
    }) as unknown as UserOpInfo

describe("getAuthorizationList", () => {
    it("keeps one entry per 7702 sender", () => {
        const delegate1: Address = "0x00000000000000000000000000000000000000d1"
        const delegate2: Address = "0x00000000000000000000000000000000000000d2"

        const list = getAuthorizationList([
            makeUserOpInfo({ sender: senderA, delegate: delegate1, nonce: 1 }),
            makeUserOpInfo({ sender: senderA, delegate: delegate2, nonce: 2 }),
            makeUserOpInfo({ sender: senderB, delegate: delegate2, nonce: 3 })
        ])

        expect(list).toHaveLength(2)
        expect(list?.[0].address).toBe(delegate1)
        expect(list?.[0].nonce).toBe(1)
        expect(list?.[1].nonce).toBe(3)
    })

    it("is undefined when no userOp carries an authorization", () => {
        expect(getAuthorizationListFromUserOps([op])).toBeUndefined()
    })
})

const beneficiary: Address = "0x2222222222222222222222222222222222222222"

const off = {
    supportsEip7623: false,
    supportsEip7976: false,
    supportsEip2780: false,
    supportsEip8037: false,
    transactionGasStipend: 21_000n,
    calldataZeroByteGas: 4n,
    calldataNonZeroByteGas: 16n,
    eip7623FloorPerTokenGas: 10n,
    eip7623TokensPerNonzeroByte: 4n,
    eip7976FloorPerTokenGas: 16n,
    eip7976FloorPerByteGas: 64n
} as unknown as AltoConfig
const eip7623 = { ...off, supportsEip7623: true } as AltoConfig
const eip7976 = { ...off, supportsEip7976: true } as AltoConfig
const eip2780 = { ...off, supportsEip2780: true } as AltoConfig
const eip8037 = { ...off, supportsEip8037: true } as AltoConfig
const both = { ...eip7623, supportsEip7976: true } as AltoConfig

const op: UserOperation = {
    sender: senderA,
    nonce: 1n,
    initCode: "0x",
    callData: `0xb61d27f6${"1100".repeat(100)}`,
    callGasLimit: 200_000n,
    verificationGasLimit: 150_000n,
    preVerificationGas: 60_000n,
    maxFeePerGas: 1_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    paymasterAndData: "0x",
    signature: `0x${"1b".repeat(65)}`
}

const op7702: UserOperation = {
    ...op,
    sender: senderB,
    eip7702Auth: {
        address: beneficiary,
        chainId: 1,
        nonce: 0,
        r: `0x${"01".repeat(32)}`,
        s: `0x${"02".repeat(32)}`,
        yParity: 0
    }
}

const op07: UserOperation = {
    sender: senderA,
    nonce: 1n,
    factory: null,
    factoryData: null,
    callData: op.callData,
    callGasLimit: 200_000n,
    verificationGasLimit: 150_000n,
    preVerificationGas: 60_000n,
    maxFeePerGas: 1_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    paymaster: null,
    paymasterVerificationGasLimit: null,
    paymasterPostOpGasLimit: null,
    paymasterData: null,
    signature: op.signature
}

// Almost no execution gas, so the calldata floor decides the limit.
const makeCalldataHeavyOp = (zeroBytes: number): UserOperation => ({
    ...op,
    callData: toHex(new Uint8Array(zeroBytes)),
    callGasLimit: 10_000n,
    verificationGasLimit: 10_000n,
    signature: "0x"
})
const bigOp = makeCalldataHeavyOp(20_000)

describe("getEip7702AuthGas", () => {
    const userOps = [
        { ...op7702, sender: senderA },
        { ...op7702, sender: senderA, nonce: 2n },
        { ...op7702, sender: senderB },
        { ...op, sender: senderC }
    ]

    it("counts one authorization per sender", () => {
        expect(getEip7702AuthGas({ config: off, userOps })).toBe(80_000n)
        // 2 x 235,606
        expect(getEip7702AuthGas({ config: eip2780, userOps })).toBe(471_212n)
    })

    it("matches the number of authorizations sent on chain", () => {
        const authorizations = getAuthorizationListFromUserOps(userOps) ?? []

        expect(authorizations).toHaveLength(2)
        expect(getEip7702AuthGas({ config: eip2780, userOps })).toBe(
            BigInt(authorizations.length) * 235_606n
        )
    })

    it("is zero without authorizations", () => {
        expect(getEip7702AuthGas({ config: eip2780, userOps: [op] })).toBe(0n)
    })
})

describe("getRefundReserveGas", () => {
    const paymaster: Address = "0x3333333333333333333333333333333333333333"
    const reserve = (userOps: UserOperation[], config = eip8037) =>
        getRefundReserveGas({ config, userOps })

    it.each([
        {
            version: "0.6",
            selfPaying: op,
            sponsored: { ...op, paymasterAndData: paymaster }
        },
        {
            version: "0.7",
            selfPaying: op07,
            sponsored: {
                ...op07,
                paymaster,
                paymasterVerificationGasLimit: 50_000n,
                paymasterPostOpGasLimit: 0n,
                paymasterData: "0x"
            }
        }
    ] as {
        version: string
        selfPaying: UserOperation
        sponsored: UserOperation
    }[])(
        "reserves for fee-paying userOps without a paymaster on $version",
        ({ selfPaying, sponsored }) => {
            const boosted = {
                ...selfPaying,
                maxFeePerGas: 0n,
                maxPriorityFeePerGas: 0n
            }
            const userOps = [selfPaying, selfPaying, sponsored, boosted]

            expect(reserve(userOps)).toBe(195_840n)
            expect(reserve([sponsored])).toBe(0n)
            expect(reserve([boosted])).toBe(0n)
            expect(reserve(userOps, off)).toBe(0n)
        }
    )

    // The refund is unused prefund, and the prefund is gas x maxFeePerGas.
    it("depends on maxFeePerGas, not on the priority fee", () => {
        expect(reserve([{ ...op, maxPriorityFeePerGas: 0n }])).toBe(97_920n)
        expect(reserve([{ ...op, maxFeePerGas: 0n }])).toBe(0n)
    })
})

describe("getCalldataFloorGas", () => {
    const calldataFloor = (config: AltoConfig, userOps = [op]) =>
        getCalldataFloorGas({ config, userOps, beneficiary })

    const calldata = toBytes(
        encodeHandleOpsCalldata({ userOps: [op], beneficiary })
    )
    const nonZeroBytes = BigInt(calldata.filter((byte) => byte !== 0).length)
    const zeroBytes = BigInt(calldata.length) - nonZeroBytes

    it("is zero with both calldata flags off", () => {
        expect(calldataFloor(off)).toBe(0n)
    })

    it("charges 64 gas per byte under EIP-7976, zero bytes included", () => {
        expect(calldataFloor(eip7976)).toBe(
            21_000n + 64n * BigInt(calldata.length)
        )
    })

    it("charges 10 gas per token under EIP-7623 alone", () => {
        expect(calldataFloor(eip7623)).toBe(
            21_000n + 10n * (zeroBytes + 4n * nonZeroBytes)
        )
    })

    it("uses the EIP-7976 price when both are on", () => {
        expect(calldataFloor(both)).toBe(calldataFloor(eip7976))
    })

    it("measures the whole bundle, not one userOp", () => {
        const bundleCalldata = toBytes(
            encodeHandleOpsCalldata({ userOps: [op, bigOp], beneficiary })
        )

        expect(calldataFloor(eip7976, [op, bigOp])).toBe(
            21_000n + 64n * BigInt(bundleCalldata.length)
        )
    })
})

describe("getLocalBundleGasLimit", () => {
    it("keeps today's limit when the flags are off", () => {
        expect(
            getLocalBundleGasLimit({
                config: off,
                userOps: [op, op7702],
                beneficiary
            })
        ).toBe(
            scaleBigIntByPercent(
                calculateAA95GasFloor({
                    userOps: [op, op7702],
                    beneficiary
                }) + 40_000n,
                105n
            )
        )
    })

    // handleOps calldata: 20,612 bytes for one bigOp, 41,124 for two.
    it("never returns less than the calldata floor plus 5%", () => {
        const limit = (userOps: UserOperation[]) =>
            getLocalBundleGasLimit({ config: eip7976, userOps, beneficiary })

        expect(limit([bigOp])).toBe(1_407_176n)
        expect(limit([bigOp, bigOp])).toBe(2_785_582n)
        expect(limit([bigOp])).toBe(
            scaleBigIntByPercent(
                getCalldataFloorGas({
                    config: eip7976,
                    userOps: [bigOp],
                    beneficiary
                }),
                105n
            )
        )
    })

    // 20,612 bytes of handleOps calldata, 51 of them non-zero: 20,765 tokens.
    // 105% of 21,000 + 10 per token.
    it("is raised to the calldata floor under EIP-7623 alone", () => {
        expect(
            getLocalBundleGasLimit({
                config: eip7623,
                userOps: [bigOp],
                beneficiary
            })
        ).toBe(240_082n)
    })

    it("keeps the execution gas when it is above the calldata floor", () => {
        const args = { userOps: [op, op7702], beneficiary }

        expect(getLocalBundleGasLimit({ config: eip7976, ...args })).toBe(
            getLocalBundleGasLimit({ config: off, ...args })
        )
    })

    // The chain charges max(execution with the authorization, calldata floor).
    it("adds nothing for an authorization when the calldata floor wins", () => {
        const { eip7702Auth } = op7702

        expect(
            getLocalBundleGasLimit({
                config: { ...eip7976, supportsEip2780: true },
                userOps: [{ ...bigOp, eip7702Auth }],
                beneficiary
            })
        ).toBe(1_407_176n)
    })

    it("adds the refund reserve before the 105% margin", () => {
        const aa95GasFloor = calculateAA95GasFloor({
            userOps: [op],
            beneficiary
        })

        expect(
            getLocalBundleGasLimit({
                config: eip8037,
                userOps: [op],
                beneficiary
            })
        ).toBe(scaleBigIntByPercent(aa95GasFloor + 97_920n, 105n))
    })

    it("adds the refund reserve to the authorization gas", () => {
        const args = { userOps: [op, op7702], beneficiary }

        expect(
            getLocalBundleGasLimit({
                config: { ...eip2780, supportsEip8037: true },
                ...args
            })
        ).toBe(
            scaleBigIntByPercent(
                calculateAA95GasFloor(args) + 235_606n + 195_840n,
                105n
            )
        )
    })

    // The refund is execution gas too.
    it("adds nothing for a refund when the calldata floor wins", () => {
        expect(
            getLocalBundleGasLimit({
                config: { ...eip7976, supportsEip8037: true },
                userOps: [bigOp],
                beneficiary
            })
        ).toBe(1_407_176n)
    })

    // Packing encodes the candidate bundle itself and hands the calldata over.
    it("uses the calldata it is given instead of encoding", () => {
        const unencodable = {} as unknown as UserOperation
        const calldata = encodeHandleOpsCalldata({
            userOps: [bigOp],
            beneficiary
        })

        expect(
            getLocalBundleGasLimit({
                config: eip7976,
                userOps: [unencodable],
                beneficiary,
                aa95GasFloor: 100_000n,
                calldata
            })
        ).toBe(1_407_176n)
    })

    // Packing calls this for every candidate userOp and already has the sum.
    it("encodes no userOp when given the sum with both calldata flags off", () => {
        const { eip7702Auth } = op7702
        const unencodable = { eip7702Auth } as unknown as UserOperation

        expect(() =>
            encodeHandleOpsCalldata({ userOps: [unencodable], beneficiary })
        ).toThrow()
        expect(
            getLocalBundleGasLimit({
                config: off,
                userOps: [unencodable],
                beneficiary,
                aa95GasFloor: 100_000n
            })
        ).toBe(147_000n)
        // 105% of 100,000 + 40,000 + 97,920.
        expect(
            getLocalBundleGasLimit({
                config: eip8037,
                userOps: [{ ...unencodable, maxFeePerGas: 1n }],
                beneficiary,
                aa95GasFloor: 100_000n
            })
        ).toBe(249_816n)
    })
})

describe("the entry check uses getLocalBundleGasLimit", () => {
    const send = (config: AltoConfig, userOp: UserOperation) =>
        addToMempoolIfValid({
            rpcHandler: {
                ensureEntryPointIsSupported: vi.fn(),
                validateUserOpFields: () => [true, ""],
                config: {
                    ...config,
                    chainId: 1,
                    utilityWalletAddress: beneficiary
                },
                logger: pino({ level: "silent" }),
                eventManager: { emitFailedValidation: vi.fn() }
            } as unknown as RpcHandler,
            userOp,
            entryPoint: "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789",
            apiVersion: "v2"
        })

    it("counts the authorization", async () => {
        const userOp = { ...op7702, callGasLimit: 20_000_000n }
        const limit = scaleBigIntByPercent(
            calculateAA95GasFloor({ userOps: [userOp], beneficiary }) + 40_000n,
            105n
        )

        await expect(send(off, userOp)).rejects.toThrow(
            `userOperation exceeds the per-transaction gas cap for this chain (cap: 16777216, required: ~${limit})`
        )
    })

    it("counts the refund reserve, like the submitted limit", async () => {
        const userOp = { ...op, callGasLimit: 20_000_000n }
        const limit = scaleBigIntByPercent(
            calculateAA95GasFloor({ userOps: [userOp], beneficiary }) + 97_920n,
            105n
        )

        await expect(send(eip8037, userOp)).rejects.toThrow(
            `userOperation exceeds the per-transaction gas cap for this chain (cap: 16777216, required: ~${limit})`
        )
        expect(
            await getBundleGasLimit({
                config: eip8037,
                userOps: [userOp],
                entryPoint: "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789",
                executorAddress: beneficiary
            })
        ).toBe(limit)
    })

    // 260,612 bytes of handleOps calldata: 105% of 21,000 + 64 per byte.
    it("counts the calldata floor", async () => {
        const userOp = makeCalldataHeavyOp(260_000)

        await expect(send(eip7976, userOp)).rejects.toThrow(
            "userOperation exceeds the per-transaction gas cap for this chain (cap: 16777216, required: ~17535176)"
        )
        await expect(send(off, userOp)).rejects.toThrow(
            "userOperation exceeds the per-transaction calldata size cap"
        )
    })
})
