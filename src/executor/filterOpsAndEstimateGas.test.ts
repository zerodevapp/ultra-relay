import {
    EntryPointV06Abi,
    type UserOpInfo,
    type UserOperationBundle
} from "@alto/types"
import pino from "pino"
import {
    type Address,
    type Hex,
    type SignedAuthorizationList,
    decodeFunctionData,
    encodeAbiParameters,
    encodeErrorResult,
    toHex
} from "viem"
import { entryPoint07Abi } from "viem/account-abstraction"
import { describe, expect, it, vi } from "vitest"
import type { AltoConfig } from "../createConfig"
import { Executor } from "./executor"
import { filterOpsAndEstimateGas } from "./filterOpsAndEstimateGas"
import { getEthCallSender } from "./senderManager"
import { getCalldataFloorGas } from "./utils"

const EXECUTOR = "0x1111111111111111111111111111111111111111" as Address
const OTHER_EXECUTOR = "0x2222222222222222222222222222222222222222" as Address
const ENTRYPOINT = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789" as Address
const SIMULATION = "0x3333333333333333333333333333333333333333" as Address
const UTILITY = "0x4444444444444444444444444444444444444444" as Address
const USER_OP_HASH = `0x${"ab".repeat(32)}` as Hex
const ARBITRUM_L1_GAS = 1_000_000n

const userOpInfo = {
    userOpHash: USER_OP_HASH,
    userOp: {
        sender: "0x5555555555555555555555555555555555555555",
        nonce: 0n,
        initCode: "0x",
        callData: "0x",
        callGasLimit: 100_000n,
        verificationGasLimit: 100_000n,
        preVerificationGas: 50_000n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        paymasterAndData: "0x",
        signature: "0x"
    }
} as unknown as UserOpInfo

const makeBundle = (userOps: UserOpInfo[]): UserOperationBundle => ({
    entryPoint: ENTRYPOINT,
    version: "0.6",
    userOps,
    submissionAttempts: 0
})

const encodeResult = (
    rejected: { userOpHash: Hex; revertReason: Hex }[],
    { gasUsed = 200_000n, balanceChange = 1n } = {}
) =>
    encodeAbiParameters(
        [
            {
                name: "result",
                type: "tuple",
                components: [
                    { name: "gasUsed", type: "uint256" },
                    { name: "balanceChange", type: "uint256" },
                    {
                        name: "rejectedUserOps",
                        type: "tuple[]",
                        components: [
                            { name: "userOpHash", type: "bytes32" },
                            { name: "revertReason", type: "bytes" }
                        ]
                    }
                ]
            }
        ],
        [{ gasUsed, balanceChange, rejectedUserOps: rejected }]
    )

type EstimateGasArgs = {
    account: Address
    data: Hex
    authorizationList?: SignedAuthorizationList
}

const makeConfig = (
    call: (args: { account?: Address }) => unknown,
    {
        rpcGasEstimate = false,
        executorPrivateKeys = [
            { address: EXECUTOR },
            { address: OTHER_EXECUTOR }
        ],
        estimateGas,
        overrides
    }: {
        rpcGasEstimate?: boolean
        executorPrivateKeys?: { address: Address }[]
        estimateGas?: (args: EstimateGasArgs) => unknown
        overrides?: Partial<AltoConfig>
    } = {}
) =>
    ({
        executorPrivateKeys,
        pimlicoSimulationContract: SIMULATION,
        utilityWalletAddress: UTILITY,
        fixedGasLimitForEstimation: 10_000_000n,
        codeOverrideSupport: false,
        chainType: "default",
        rpcGasEstimate,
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
        eip7976FloorPerByteGas: 64n,
        publicClient: {
            call: vi.fn(call),
            estimateGas,
            // Only the Arbitrum overhead calls this.
            simulateContract: async () => ({
                result: [ARBITRUM_L1_GAS, 0n, 0n]
            })
        },
        ...overrides
    }) as unknown as AltoConfig

const run = (config: AltoConfig, userOps: UserOpInfo[] = [userOpInfo]) =>
    filterOpsAndEstimateGas({
        userOpBundle: makeBundle(userOps),
        config,
        logger: pino({ level: "silent" }),
        networkBaseFee: 1n
    })

describe("filterOpsAndEstimateGas simulation sender", () => {
    it("simulates from the first executor key", async () => {
        const config = makeConfig(async () => ({ data: encodeResult([]) }))

        await run(config)

        expect(config.publicClient.call).toHaveBeenCalledWith(
            expect.objectContaining({ account: EXECUTOR })
        )
    })

    it("rejects a userOp that fails only when tx.origin is the executor, before any send", async () => {
        const revertReason = encodeErrorResult({
            abi: entryPoint07Abi,
            errorName: "FailedOpWithRevert",
            args: [0n, "AA33 reverted", "0x"]
        })
        const config = makeConfig(async (args) => ({
            data: encodeResult(
                args.account === EXECUTOR
                    ? [{ userOpHash: USER_OP_HASH, revertReason }]
                    : []
            )
        }))

        const result = await run(config)

        if (result.status !== "all_ops_rejected") {
            throw new Error(`unexpected status ${result.status}`)
        }
        expect(result.rejectedUserOps[0].userOpHash).toBe(USER_OP_HASH)
        expect(result.rejectedUserOps[0].reason).toContain("AA33")
    })

    it("returns undefined sender when no executor keys are configured", () => {
        const config = { executorPrivateKeys: [] } as unknown as AltoConfig

        expect(getEthCallSender({ config })).toBeUndefined()
    })
})

// It says nothing about any one userOp, so the result names none as rejected.
describe("failed simulation", () => {
    const error = new Error("simulation failed")

    it.each([
        ["the simulation call", makeConfig(() => Promise.reject(error))],
        [
            "the gas estimate",
            makeConfig(async () => ({ data: encodeResult([]) }), {
                rpcGasEstimate: true,
                estimateGas: () => Promise.reject(error)
            })
        ]
    ])("returns only the error when %s fails", async (_, config) => {
        const result = await run(config)

        expect(result).toStrictEqual({ status: "unhandled_error", error })
        expect((result as { error: unknown }).error).toBe(error)
    })
})

describe("rpc gas estimate", () => {
    const estimate = async ({
        executorPrivateKeys,
        userOps
    }: {
        executorPrivateKeys?: { address: Address }[]
        userOps?: UserOpInfo[]
    } = {}) => {
        const estimateGas = vi.fn(async (_args: EstimateGasArgs) => 500_000n)
        const config = makeConfig(async () => ({ data: encodeResult([]) }), {
            rpcGasEstimate: true,
            executorPrivateKeys,
            estimateGas
        })

        const result = await run(config, userOps)

        expect(result.status).toBe("success")
        const [request] = estimateGas.mock.calls[0]
        const { args } = decodeFunctionData({
            abi: EntryPointV06Abi,
            data: request.data
        })
        return { account: request.account, beneficiary: args?.[1], request }
    }

    it("estimates from the first executor, which is also the beneficiary", async () => {
        const { account, beneficiary } = await estimate()

        expect(account).toBe(EXECUTOR)
        expect(beneficiary).toBe(EXECUTOR)
    })

    it("falls back to the utility wallet when no executor key is configured", async () => {
        const { account, beneficiary } = await estimate({
            executorPrivateKeys: []
        })

        expect(account).toBe(UTILITY)
        expect(beneficiary).toBe(UTILITY)
    })

    it("sends the authorizations of 7702 userOps", async () => {
        const eip7702Auth = {
            address: SIMULATION,
            chainId: 1,
            nonce: 7,
            r: `0x${"01".repeat(32)}`,
            s: `0x${"02".repeat(32)}`,
            yParity: 0
        }

        const { request } = await estimate({
            userOps: [
                {
                    ...userOpInfo,
                    userOp: { ...userOpInfo.userOp, eip7702Auth }
                } as UserOpInfo
            ]
        })

        expect(request.authorizationList).toEqual([eip7702Auth])
    })

    it("omits the authorization list when no userOp has one", async () => {
        const { request } = await estimate()

        expect(request).not.toHaveProperty("authorizationList")
    })
})

describe("local bundle gas limit", () => {
    // 20,612 bytes of handleOps calldata: 105% of 21,000 + 64 per byte.
    it("is at least the calldata floor plus 5%", async () => {
        const bigOp = {
            ...userOpInfo,
            userOp: {
                ...userOpInfo.userOp,
                callData: toHex(new Uint8Array(20_000)),
                callGasLimit: 10_000n,
                verificationGasLimit: 10_000n
            }
        } as UserOpInfo
        const config = makeConfig(async () => ({ data: encodeResult([]) }), {
            overrides: { supportsEip7976: true }
        })

        const result = await run(config, [bigOp])

        expect(result).toMatchObject({
            status: "success",
            bundleGasLimit: 1_407_176n
        })
    })
})

describe.each([false, true])(
    "bundle bid, rpcGasEstimate %s",
    (rpcGasEstimate) => {
        const GWEI = 1_000_000_000n
        // Simulated gas and fees of a new account's first paid 7702 userOp.
        const GAS_USED = 151_386n
        const FEES = 472_673n * GWEI
        // 20,000 bytes, none of them zero
        const BIG_CALLDATA = `0x${"ff".repeat(20_000)}` as Hex

        const makeUserOp = ({
            id,
            is7702 = false,
            isBoosted = false,
            callData = "0x"
        }: {
            id: number
            is7702?: boolean
            isBoosted?: boolean
            callData?: Hex
        }) => {
            const feePerGas = isBoosted ? 0n : GWEI

            return {
                userOpHash: toHex(id, { size: 32 }),
                userOp: {
                    ...userOpInfo.userOp,
                    sender: toHex(id, { size: 20 }),
                    callData,
                    preVerificationGas: 300_000n,
                    maxFeePerGas: feePerGas,
                    maxPriorityFeePerGas: feePerGas,
                    ...(is7702 && {
                        eip7702Auth: {
                            address: SIMULATION,
                            chainId: 1,
                            nonce: 0,
                            r: toHex(1, { size: 32 }),
                            s: toHex(2, { size: 32 }),
                            yParity: 0
                        }
                    })
                }
            } as unknown as UserOpInfo
        }

        const filter = async ({
            userOps,
            rejected = [],
            gasUsed = GAS_USED,
            ...overrides
        }: {
            userOps: UserOpInfo[]
            rejected?: UserOpInfo[]
            gasUsed?: bigint
        } & Partial<AltoConfig>) => {
            const data = encodeResult(
                rejected.map(({ userOpHash }) => ({
                    userOpHash,
                    revertReason: "0x"
                })),
                { gasUsed, balanceChange: FEES }
            )
            const config = makeConfig(async () => ({ data }), {
                rpcGasEstimate,
                estimateGas: async () => 500_000n,
                overrides
            })

            const result = await run(config, userOps)

            if (result.status !== "success") {
                throw new Error(`unexpected status ${result.status}`)
            }
            return { ...result, config }
        }

        const getCalldataFloor = (config: AltoConfig, userOps: UserOpInfo[]) =>
            getCalldataFloorGas({
                config,
                userOps: userOps.map(({ userOp }) => userOp),
                beneficiary: EXECUTOR
            })

        const getBid = (
            result: { totalBeneficiaryFees: bigint; bundleGasUsed: bigint },
            { legacyTransactions = false } = {}
        ) =>
            Executor.prototype.getBundleGasPrice.call(
                {
                    config: {
                        chainType: "default",
                        bundlerInitialCommission: 10n,
                        legacyTransactions
                    }
                } as unknown as Executor,
                {
                    bundle: { submissionAttempts: 0 } as never,
                    networkGasPrice: {
                        maxFeePerGas: GWEI,
                        maxPriorityFeePerGas: GWEI / 10n
                    },
                    networkBaseFee: (GWEI * 9n) / 10n,
                    totalBeneficiaryFees: result.totalBeneficiaryFees,
                    bundleGasUsed: result.bundleGasUsed
                }
            )

        describe("authorization gas", () => {
            it("is counted when supports-eip2780 is on", async () => {
                const { bundleGasUsed } = await filter({
                    userOps: [makeUserOp({ id: 1, is7702: true })],
                    supportsEip2780: true
                })

                // 151,386 + 21,000 + 235,606
                expect(bundleGasUsed).toBe(407_992n)
            })

            it("is not counted when supports-eip2780 is off", async () => {
                const userOps = [makeUserOp({ id: 1, is7702: true })]

                const off = await filter({ userOps })
                const otherFlagsOn = await filter({
                    userOps,
                    supportsEip7623: true,
                    supportsEip7976: true,
                    supportsEip8037: true
                })

                // Not even the 40,000 per authorization of the bundle gas limit.
                expect(off.bundleGasUsed).toBe(172_386n)
                expect(otherFlagsOn.bundleGasUsed).toBe(172_386n)
            })

            it("is counted only for userOps that survived the filter", async () => {
                const survivor = makeUserOp({ id: 1, is7702: true })
                const rejected = makeUserOp({ id: 2, is7702: true })

                const { bundleGasUsed, userOpsToBundle } = await filter({
                    userOps: [survivor, rejected],
                    rejected: [rejected],
                    supportsEip2780: true
                })

                expect(userOpsToBundle).toEqual([survivor])
                expect(bundleGasUsed).toBe(407_992n)
            })

            it("is counted once for two userOps of one sender", async () => {
                const first = makeUserOp({ id: 1, is7702: true })
                const second = { ...first, userOpHash: toHex(2, { size: 32 }) }

                const { bundleGasUsed, userOpsToBundle } = await filter({
                    userOps: [first, second],
                    supportsEip2780: true
                })

                expect(userOpsToBundle).toHaveLength(2)
                expect(bundleGasUsed).toBe(407_992n)
            })

            it("is counted for boosted userOps in a mixed bundle", async () => {
                const { bundleGasUsed } = await filter({
                    userOps: [
                        makeUserOp({ id: 1, is7702: true }),
                        makeUserOp({ id: 2, is7702: true, isBoosted: true })
                    ],
                    gasUsed: 302_772n,
                    supportsEip2780: true
                })

                // 302,772 + 21,000 + 2 * 235,606
                expect(bundleGasUsed).toBe(794_984n)
            })

            it("does not bring in the refund reserve, which the simulation already runs", async () => {
                const { bundleGasUsed } = await filter({
                    userOps: [makeUserOp({ id: 1, is7702: true })],
                    supportsEip2780: true,
                    supportsEip8037: true
                })

                expect(bundleGasUsed).toBe(407_992n)
            })
        })

        // handleOps calldata of one userOp with BIG_CALLDATA: 20,612 bytes, of
        // which 612 are the selector and ABI words. 20,053 are not zero.
        // EIP-7976: 21,000 + 64 * 20,612
        const CALLDATA_FLOOR_7976 = 1_340_168n
        // EIP-7623: 21,000 + 10 * (559 zero + 4 * 20,053 non-zero)
        const CALLDATA_FLOOR_7623 = 828_710n

        describe("calldata floor", () => {
            it.each<{
                name: string
                flags: Partial<AltoConfig>
                expected: bigint
            }>([
                {
                    name: "supports-eip7976",
                    flags: { supportsEip7976: true },
                    expected: CALLDATA_FLOOR_7976
                },
                {
                    name: "supports-eip7623",
                    flags: { supportsEip7623: true },
                    expected: CALLDATA_FLOOR_7623
                },
                {
                    name: "all Glamsterdam flags",
                    flags: {
                        supportsEip7976: true,
                        supportsEip2780: true,
                        supportsEip8037: true
                    },
                    expected: CALLDATA_FLOOR_7976
                }
            ])(
                "is the least we count with $name",
                async ({ flags, expected }) => {
                    const userOps = [
                        makeUserOp({
                            id: 1,
                            is7702: true,
                            callData: BIG_CALLDATA
                        })
                    ]

                    const { bundleGasUsed, config } = await filter({
                        userOps,
                        ...flags
                    })

                    const calldataFloor = getCalldataFloor(config, userOps)
                    expect(calldataFloor).toBe(expected)
                    expect(calldataFloor).toBeGreaterThan(407_992n)
                    expect(bundleGasUsed).toBe(calldataFloor)
                }
            )

            it("is not counted when both calldata flags are off", async () => {
                const { bundleGasUsed } = await filter({
                    userOps: [makeUserOp({ id: 1, callData: BIG_CALLDATA })]
                })

                expect(bundleGasUsed).toBe(172_386n)
            })

            it("ignores the calldata of a rejected userOp", async () => {
                const rejected = makeUserOp({ id: 2, callData: BIG_CALLDATA })

                const { bundleGasUsed } = await filter({
                    userOps: [makeUserOp({ id: 1 }), rejected],
                    rejected: [rejected],
                    supportsEip7976: true
                })

                expect(bundleGasUsed).toBe(172_386n)
            })

            // Under EIP-7623 a zero byte is cheaper, so the beneficiary's address
            // changes the calldata floor.
            it("names the same beneficiary as the bundle gas limit", async () => {
                const userOps = [makeUserOp({ id: 1, callData: BIG_CALLDATA })]
                const utilityWalletAddress = toHex(1, { size: 20 })

                const { bundleGasUsed, config } = await filter({
                    userOps,
                    supportsEip7623: true,
                    utilityWalletAddress
                })
                const noExecutor = await filter({
                    userOps,
                    supportsEip7623: true,
                    utilityWalletAddress,
                    executorPrivateKeys: []
                })

                expect(bundleGasUsed).toBe(getCalldataFloor(config, userOps))
                expect(bundleGasUsed).toBe(CALLDATA_FLOOR_7623)
                // 19 zero bytes at 10 gas instead of 40
                expect(noExecutor.bundleGasUsed).toBe(bundleGasUsed - 570n)
            })
        })

        it("adds the Arbitrum overhead on top of the calldata floor", async () => {
            const userOps = [makeUserOp({ id: 1, callData: BIG_CALLDATA })]

            const { bundleGasUsed, config } = await filter({
                userOps,
                chainType: "arbitrum",
                supportsEip7623: true
            })

            expect(bundleGasUsed).toBe(
                getCalldataFloor(config, userOps) + ARBITRUM_L1_GAS
            )
            expect(bundleGasUsed).toBe(CALLDATA_FLOOR_7623 + ARBITRUM_L1_GAS)
        })

        it("does not bid more than the bundle earns", async () => {
            const result = await filter({
                userOps: [makeUserOp({ id: 1, is7702: true })],
                supportsEip2780: true
            })

            expect(result.totalBeneficiaryFees).toBe(472_673_000_000_000n)
            const { maxFeePerGas } = getBid(result)
            expect(maxFeePerGas).toBe(1_042_681_473n)
            expect(maxFeePerGas * 407_992n).toBeLessThanOrEqual(
                result.totalBeneficiaryFees
            )
        })

        it("bids as before when the flags are off", async () => {
            const result = await filter({
                userOps: [makeUserOp({ id: 1, is7702: true })]
            })

            expect(getBid(result).maxFeePerGas).toBe(2_467_750_860n)
        })

        // This is about the price paid at the current base fee. The fee cap can be
        // below the network's maxFeePerGas, as for any other paid userOp.
        it.each<{
            name: string
            input: Parameters<typeof filter>[0]
        }>([
            {
                name: "a mixed bundle",
                input: {
                    userOps: [
                        makeUserOp({ id: 1, is7702: true }),
                        makeUserOp({ id: 2, is7702: true, isBoosted: true })
                    ],
                    gasUsed: 302_772n,
                    supportsEip2780: true
                }
            },
            {
                name: "a calldata-heavy bundle",
                input: {
                    userOps: [makeUserOp({ id: 1, callData: BIG_CALLDATA })],
                    supportsEip7623: true
                }
            }
        ])(
            "pays no less than the network price at the current base fee for $name",
            async ({ input }) => {
                const result = await filter(input)

                expect(result.totalBeneficiaryFees).toBe(FEES)
                // The bundle earns less per gas than the network price.
                expect(FEES / result.bundleGasUsed).toBeLessThan(GWEI)
                expect(getBid(result)).toEqual({
                    maxFeePerGas: GWEI,
                    maxPriorityFeePerGas: GWEI / 10n
                })
                expect(getBid(result, { legacyTransactions: true })).toEqual({
                    maxFeePerGas: GWEI,
                    maxPriorityFeePerGas: GWEI
                })
            }
        )
    }
)
