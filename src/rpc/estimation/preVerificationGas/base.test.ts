import { setTimeout } from "node:timers/promises"
import type { GasPriceManager } from "@alto/handlers"
import type { UserOperation } from "@alto/types"
import pino from "pino"
import { type Address, type Hex, concat, toHex, zeroAddress } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { describe, expect, test, vi } from "vitest"
import type { AltoConfig } from "../../../createConfig"
import { ethEstimateUserOperationGasHandler } from "../../methods/eth_estimateUserOperationGas"
import { addToMempoolIfValid } from "../../methods/eth_sendUserOperation"
import { RpcHandler } from "../../rpcHandler"
import { encodeUserOp } from "./encodeUserOp"
import {
    getBasePvgComponent,
    getDynamicPvgComponent,
    getL2PvgComponent
} from "./index"

// The calculator reaches utils/logger, which builds a Logtail transport at
// module load when BETTER_STACK_TOKEN is set.
vi.hoisted(() => {
    process.env.BETTER_STACK_TOKEN = ""
})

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
    eip7976FloorPerByteGas: 64n,
    v6CallGasLimitMultiplier: 100n,
    v6VerificationGasLimitMultiplier: 100n,
    v7CallGasLimitMultiplier: 100n,
    v7PaymasterPostOpGasLimitMultiplier: 100n
} as unknown as AltoConfig
const eip7623 = { ...off, supportsEip7623: true } as AltoConfig
const eip7976 = { ...off, supportsEip7976: true } as AltoConfig

const sender: Address = "0x1111111111111111111111111111111111111111"
const entryPoint: Address = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789"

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

const quote = async ({
    config,
    userOp = bigOp
}: {
    config: AltoConfig
    userOp?: UserOperation
}) =>
    getBasePvgComponent({
        userOp,
        config,
        dynamicPvgComponent: await getDynamicPvgComponent({
            userOp,
            entryPoint,
            config
        })
    })

describe("getBasePvgComponent with EIP-7976", () => {
    const encoded = encodeUserOp(bigOp)
    const nonZeroBytes = BigInt(encoded.filter((byte) => byte !== 0).length)
    const tokens = BigInt(encoded.length) + 3n * nonZeroBytes

    test("charges 64 gas for every byte", async () => {
        expect(encoded.length).toBe(20_576)
        expect(await quote({ config: eip7976 })).toBe(1_337_864n)
        expect(21_000n + 64n * 20_576n).toBe(1_337_864n)
    })

    test("wins over EIP-7623 when both are on", async () => {
        const both = { ...eip7976, supportsEip7623: true } as AltoConfig

        expect(await quote({ config: both })).toBe(1_337_864n)
    })

    test("keeps the EIP-7623 quote with the flag off", async () => {
        expect(await quote({ config: eip7623 })).toBe(21_000n + 10n * tokens)
    })

    test("keeps the ordinary quote with both flags off", async () => {
        // Stipend, fixed overhead, per userOp, and 9.2 gas per callData word.
        expect(await quote({ config: off })).toBe(
            4n * tokens + 21_000n + 21_000n + 18_300n + 5_750n
        )
    })

    test("does not change a quote above the calldata floor", async () => {
        const userOp = { ...bigOp, callData: "0x", callGasLimit: 900_000n }

        expect(
            await quote({ config: eip7976, userOp: userOp as UserOperation })
        ).toBe(await quote({ config: off, userOp: userOp as UserOperation }))
    })
})

const delegate: Address = "0x2222222222222222222222222222222222222222"

const plainOp: UserOperation = { ...bigOp, callData: "0xb61d27f6" }

const withAuth = (address: Address = delegate, nonce = 0): UserOperation => ({
    ...plainOp,
    eip7702Auth: {
        address,
        chainId: 1,
        nonce,
        r: `0x${"01".repeat(32)}`,
        s: `0x${"02".repeat(32)}`,
        yParity: 0
    }
})

type AccountState = {
    code?: Hex
    nonce?: number
    balance?: bigint
    deposit?: bigint
}

const makePublicClient = ({
    code,
    nonce = 0,
    balance = 0n,
    deposit = 0n
}: AccountState = {}) => ({
    getCode: vi.fn(async (_args: { address: Address }) => code),
    getTransactionCount: vi.fn(async (_args: { address: Address }) => nonce),
    getBalance: vi.fn(async (_args: { address: Address }) => balance),
    readContract: vi.fn(
        async (_args: {
            address: Address
            functionName: string
            args: Address[]
        }) => deposit
    )
})

type MockPublicClient = ReturnType<typeof makePublicClient>

const withClient = (
    publicClient: MockPublicClient,
    flags: Partial<AltoConfig> = { supportsEip2780: true }
): AltoConfig => ({ ...off, ...flags, publicClient }) as unknown as AltoConfig

const expectNoStateReads = (publicClient: MockPublicClient) => {
    for (const read of Object.values(publicClient)) {
        expect(read).not.toHaveBeenCalled()
    }
}

describe("getDynamicPvgComponent with EIP-2780", () => {
    const dynamic = (config: AltoConfig, userOp: UserOperation) =>
        getDynamicPvgComponent({ userOp, entryPoint, config })

    // The authorization carries the account's nonce, as validateEip7702Auth
    // requires. It decides what is read.
    const cases: {
        name: string
        state: AccountState
        authDelegate?: Address
        gas: bigint
        read?: keyof MockPublicClient
    }[] = [
        {
            name: "an account that does not exist",
            state: {},
            gas: 235_606n,
            read: "getBalance"
        },
        {
            name: "a funded account with nonce 0",
            state: { balance: 1n },
            gas: 52_006n,
            read: "getBalance"
        },
        {
            name: "a missing account and no delegate",
            state: {},
            authDelegate: zeroAddress,
            gas: 200_416n,
            read: "getBalance"
        },
        {
            name: "an existing account without a delegate",
            state: { nonce: 1, code: "0x" },
            gas: 52_006n,
            read: "getCode"
        },
        // viem returns undefined, not "0x", when there is no code.
        {
            name: "an existing account with undefined code",
            state: { nonce: 1 },
            gas: 52_006n,
            read: "getCode"
        },
        {
            name: "an account that is already delegated",
            state: { nonce: 1, code: concat(["0xef0100", delegate]) },
            gas: 16_816n,
            read: "getCode"
        },
        {
            name: "an authorization that clears the delegate",
            state: { nonce: 1 },
            authDelegate: zeroAddress,
            gas: 16_816n
        },
        // Not a delegation: the 0xef0100 prefix decides, not having code.
        {
            name: "an account with contract code",
            state: { nonce: 1, code: "0x6080604052" },
            gas: 52_006n,
            read: "getCode"
        }
    ]

    test.each(cases)(
        "is $gas gas for $name",
        async ({ state, authDelegate, gas, read }) => {
            const publicClient = makePublicClient(state)
            const userOp = withAuth(authDelegate, state.nonce)

            expect(await dynamic(withClient(publicClient), userOp)).toBe(gas)
            for (const [name, { mock }] of Object.entries(publicClient)) {
                expect(mock.calls, name).toEqual(
                    name === read ? [[{ address: sender }]] : []
                )
            }
        }
    )

    test.each([
        { contractAddress: delegate, gas: 235_606n },
        { contractAddress: zeroAddress, gas: 200_416n }
    ])(
        "is $gas gas for the contractAddress $contractAddress",
        async ({ contractAddress, gas }) => {
            const { address, ...auth } = withAuth().eip7702Auth as {
                address: Address
            }
            const userOp = {
                ...plainOp,
                eip7702Auth: { ...auth, contractAddress }
            } as UserOperation

            expect(await dynamic(withClient(makePublicClient()), userOp)).toBe(
                gas
            )
        }
    )

    // The chain charges max(execution with the authorization, calldata floor),
    // so this is the quote of bigOp without one.
    test("adds nothing when the calldata floor wins", async () => {
        const config = {
            ...withClient(makePublicClient()),
            supportsEip7976: true
        }
        const userOp = { ...withAuth(), callData: bigOp.callData }

        expect(await quote({ config, userOp })).toBe(1_337_864n)
    })

    test("is 0 and reads no state without an authorization", async () => {
        const publicClient = makePublicClient()

        expect(await dynamic(withClient(publicClient), plainOp)).toBe(0n)
        expectNoStateReads(publicClient)
    })

    test("is 25,000 gas and reads no state with the flag off", async () => {
        const publicClient = makePublicClient()

        expect(await dynamic(withClient(publicClient, {}), withAuth())).toBe(
            25_000n
        )
        expectNoStateReads(publicClient)
    })

    test.each([
        { read: "getBalance" as const, nonce: 0 },
        { read: "getCode" as const, nonce: 1 }
    ])("fails when $read fails", async ({ read, nonce }) => {
        const publicClient = makePublicClient()
        publicClient[read].mockRejectedValue(new Error("node is down"))

        await expect(
            dynamic(withClient(publicClient), withAuth(delegate, nonce))
        ).rejects.toThrow("node is down")
    })
})

const userOp07: UserOperation = {
    sender,
    nonce: 1n,
    factory: null,
    factoryData: null,
    callData: "0xb61d27f6",
    callGasLimit: 10_000n,
    verificationGasLimit: 10_000n,
    preVerificationGas: 60_000n,
    maxFeePerGas: 1_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    paymaster: null,
    paymasterVerificationGasLimit: null,
    paymasterPostOpGasLimit: null,
    paymasterData: null,
    signature: "0x"
}

describe.each([
    {
        flag: "supports-eip7976",
        config: eip7976,
        calldataGas: (bytes: bigint, _nonZeroBytes: bigint) => 64n * bytes
    },
    {
        flag: "supports-eip7623",
        config: eip7623,
        calldataGas: (bytes: bigint, nonZeroBytes: bigint) =>
            10n * (bytes + 3n * nonZeroBytes)
    }
])(
    "the gas deducted from a calldata floor quote with $flag",
    ({ config, calldataGas }) => {
        // Enough callData for the calldata floor to still win after a deduction
        // of 101,000 gas.
        const bigOp07: UserOperation = {
            ...userOp07,
            callData: toHex(new Uint8Array(40_000))
        }

        // The stipend plus the calldata floor of the encoded userOperation.
        const calldataCost = (userOp: UserOperation) => {
            const encoded = encodeUserOp(userOp)
            const nonZeroBytes = encoded.filter((byte) => byte !== 0).length
            return (
                21_000n +
                calldataGas(BigInt(encoded.length), BigInt(nonZeroBytes))
            )
        }

        test.each([
            { callGasLimit: 10_000n, verificationGasLimit: 10_000n },
            { callGasLimit: 9_000_000n, verificationGasLimit: 10_000n },
            { callGasLimit: 10_000n, verificationGasLimit: 9_000_000n },
            { callGasLimit: 9_000_000n, verificationGasLimit: 9_000_000n }
        ])(
            "is 0 on 0.6 with callGasLimit $callGasLimit and verificationGasLimit $verificationGasLimit",
            async (gasLimits) => {
                const userOp = { ...bigOp, ...gasLimits }

                expect(await quote({ config, userOp })).toBe(
                    calldataCost(bigOp)
                )
            }
        )

        test.each([
            { name: "without a paymaster", paymasterFields: {} },
            {
                name: "with a paymaster",
                paymasterFields: {
                    paymaster: delegate,
                    paymasterVerificationGasLimit: 50_000n,
                    paymasterData: "0x" as const
                }
            }
        ])(
            "ignores paymasterPostOpGasLimit on 0.7 $name",
            async ({ paymasterFields }) => {
                for (const paymasterPostOpGasLimit of [0n, 9_000_000n]) {
                    const userOp = {
                        ...bigOp07,
                        ...paymasterFields,
                        paymasterPostOpGasLimit
                    }

                    // 10% of the callGasLimit of 10,000.
                    expect(await quote({ config, userOp })).toBe(
                        calldataCost(userOp) - 1_000n
                    )
                }
            }
        )

        test("is 10% of callGasLimit on 0.7", async () => {
            const raised = { ...bigOp07, callGasLimit: 1_010_000n }

            expect(
                (await quote({ config, userOp: bigOp07 })) -
                    (await quote({ config, userOp: raised }))
            ).toBe(100_000n)
        })
    }
)

describe("getDynamicPvgComponent with EIP-8037", () => {
    const flags = { supportsEip8037: true }
    const paymaster: Address = "0x3333333333333333333333333333333333333333"

    // What the flag adds to the quote.
    const refundGas = async (
        publicClient: MockPublicClient,
        userOp: UserOperation
    ) =>
        (await quote({ config: withClient(publicClient, flags), userOp })) -
        (await quote({ config: off, userOp }))

    test.each([
        { version: "0.6", userOp: plainOp },
        { version: "0.7", userOp: userOp07 }
    ])(
        "adds 97,920 gas when the sender's deposit is empty on $version",
        async ({ userOp }) => {
            const publicClient = makePublicClient()
            const { readContract, ...accountReads } = publicClient

            expect(await refundGas(publicClient, userOp)).toBe(97_920n)
            expect(readContract).toHaveBeenCalledOnce()
            expect(readContract.mock.calls[0][0]).toMatchObject({
                address: entryPoint,
                functionName: "balanceOf",
                args: [sender]
            })
            for (const read of Object.values(accountReads)) {
                expect(read).not.toHaveBeenCalled()
            }
        }
    )

    test("adds nothing when the sender has a deposit", async () => {
        const publicClient = makePublicClient({ deposit: 1n })

        expect(await refundGas(publicClient, plainOp)).toBe(0n)
        expect(publicClient.readContract).toHaveBeenCalledOnce()
    })

    test.each([
        {
            version: "0.6",
            userOp: { ...plainOp, paymasterAndData: paymaster }
        },
        {
            version: "0.7",
            userOp: {
                ...userOp07,
                paymaster,
                paymasterVerificationGasLimit: 50_000n,
                paymasterPostOpGasLimit: 0n,
                paymasterData: "0x"
            }
        }
    ] as { version: string; userOp: UserOperation }[])(
        "adds nothing and reads no state with a paymaster on $version",
        async ({ userOp }) => {
            const publicClient = makePublicClient()

            expect(await refundGas(publicClient, userOp)).toBe(0n)
            expectNoStateReads(publicClient)
        }
    )

    test("adds nothing and reads no state with the flag off", async () => {
        const publicClient = makePublicClient()

        expect(
            await quote({
                config: withClient(publicClient, {}),
                userOp: plainOp
            })
        ).toBe(await quote({ config: off, userOp: plainOp }))
        expectNoStateReads(publicClient)
    })

    test("adds to the authorization gas", async () => {
        const config = withClient(makePublicClient(), {
            ...flags,
            supportsEip2780: true
        })

        expect(
            (await quote({ config, userOp: withAuth() })) -
                (await quote({ config: off, userOp: plainOp }))
        ).toBe(235_606n + 97_920n)
    })

    // The refund is execution gas too, so this is the quote of bigOp without it.
    test("adds nothing when the calldata floor wins", async () => {
        const config = withClient(makePublicClient(), {
            ...flags,
            supportsEip7976: true
        })

        expect(await quote({ config })).toBe(1_337_864n)
    })

    test("fails when the deposit read fails", async () => {
        const publicClient = makePublicClient()
        publicClient.readContract.mockRejectedValue(new Error("node is down"))

        await expect(
            quote({ config: withClient(publicClient, flags), userOp: plainOp })
        ).rejects.toThrow("node is down")
    })
})

// Both methods must await getDynamicPvgComponent before they add it to the quote.
// If eth_sendUserOperation did not, the comparison with preVerificationGas would
// always be false, and any preVerificationGas would pass.
describe("the RPC methods charge the authorization and the refund", () => {
    const flags = { supportsEip2780: true, supportsEip8037: true }
    const pass = async () => [true, ""]

    const simulation = {
        result: "success",
        data: {
            callGasLimit: 100_000n,
            verificationGasLimit: 100_000n,
            executionResult: { preOpGas: 100_000n, paid: 200_000n }
        }
    }

    type Overrides = {
        config?: Record<string, unknown>
        simulate?: () => Promise<unknown>
        validateEip7702Auth?: RpcHandler["validateEip7702Auth"]
        gasPriceManager?: Record<string, unknown>
        eip7702CodeCache?: Map<Address, boolean>
    }

    const makeRpcHandler = (
        publicClient: MockPublicClient,
        { config, simulate = async () => simulation, ...rest }: Overrides = {}
    ) =>
        ({
            config: {
                ...withClient(publicClient, flags),
                chainId: 10,
                chainType: "default",
                simulationCallGasLimit: 1_000_000n,
                simulationVerificationGasLimit: 1_000_000n,
                paymasterGasLimitMultiplier: 100n,
                v6PreVerificationGasLimitMultiplier: 100n,
                dangerousSkipUserOperationValidation: true,
                ...config
            },
            logger: pino({ level: "silent" }),
            eventManager: { emitFailedValidation: vi.fn() },
            ensureEntryPointIsSupported: vi.fn(),
            validateUserOpFields: () => [true, ""],
            validateEip7702Auth: pass,
            preMempoolChecks: pass,
            getNonceSeq: async () => 1n,
            mempool: { getQueuedOutstandingUserOps: async () => [], add: pass },
            validator: {
                validateUserOp: async () => ({}),
                getExecutionResult: simulate,
                validateHandleOp: async ({
                    userOp
                }: { userOp: UserOperation }) => userOp
            },
            ...rest
        }) as unknown as RpcHandler

    const send = ({
        publicClient,
        userOp,
        apiVersion = "v2",
        boost = false,
        overrides
    }: {
        publicClient: MockPublicClient
        userOp: UserOperation
        apiVersion?: "v1" | "v2"
        boost?: boolean
        overrides?: Overrides
    }) =>
        addToMempoolIfValid({
            rpcHandler: makeRpcHandler(publicClient, overrides),
            userOp,
            entryPoint,
            apiVersion,
            boost
        })

    const estimate = async ({
        publicClient,
        userOp,
        overrides
    }: {
        publicClient: MockPublicClient
        userOp: UserOperation
        overrides?: Overrides
    }) =>
        ethEstimateUserOperationGasHandler.handler({
            rpcHandler: makeRpcHandler(publicClient, overrides),
            params: [userOp, entryPoint],
            apiVersion: "v2"
        })

    const methods = [
        { method: "eth_sendUserOperation", call: send },
        { method: "eth_estimateUserOperationGas", call: estimate }
    ]

    test("eth_sendUserOperation rejects one gas below the quote", async () => {
        const publicClient = makePublicClient()
        const required = await quote({
            config: withClient(publicClient, flags),
            userOp: withAuth()
        })
        publicClient.readContract.mockClear()
        const sendWith = (preVerificationGas: bigint) =>
            send({
                publicClient,
                userOp: { ...withAuth(), preVerificationGas }
            })

        await expect(sendWith(required - 1n)).rejects.toThrow(
            `preVerificationGas is not enough, required: ${required}, got: ${required - 1n}`
        )
        await expect(sendWith(required)).resolves.toMatchObject({
            result: "added"
        })
        for (const [args] of publicClient.readContract.mock.calls) {
            expect(args).toMatchObject({ address: entryPoint, args: [sender] })
        }
        expect(publicClient.readContract).toHaveBeenCalledTimes(2)
    })

    test.each([
        { name: "a boosted userOp", boost: true },
        { name: "api version v1", apiVersion: "v1" as const }
    ])(
        "eth_sendUserOperation reads no state for $name",
        async ({ boost, apiVersion }) => {
            const publicClient = makePublicClient()

            await expect(
                send({
                    publicClient,
                    userOp: { ...withAuth(), preVerificationGas: 0n },
                    boost,
                    apiVersion
                })
            ).resolves.toMatchObject({ result: "added" })
            expectNoStateReads(publicClient)
        }
    )

    test("eth_estimateUserOperationGas quotes both", async () => {
        const quoteOf = async (userOp: UserOperation, deposit = 0n) => {
            const publicClient = makePublicClient({ deposit })
            const result = await estimate({ publicClient, userOp })
            expect(publicClient.readContract.mock.calls[0][0]).toMatchObject({
                address: entryPoint,
                args: [sender]
            })
            return result.preVerificationGas
        }

        const plain = await quoteOf(plainOp)

        expect((await quoteOf(withAuth())) - plain).toBe(235_606n)
        expect(plain - (await quoteOf(plainOp, 1n))).toBe(97_920n)
    })

    // At this gas price Etherlink's part is larger than everything else. The
    // calldata floor absorbs the authorization and the refund, but not that.
    describe("on Etherlink, when the calldata floor wins", () => {
        const userOp = { ...withAuth(), callData: bigOp.callData }
        const overrides = {
            config: { chainType: "etherlink", supportsEip7976: true },
            gasPriceManager: {
                getHighestMaxFeePerGas: async () => 1n,
                getGasPrice: async () => ({ maxFeePerGas: 1n })
            }
        }
        // The part depends on the size of the transaction, not on its gas limits.
        const l2PvgComponent = () =>
            getL2PvgComponent({
                ...(overrides as unknown as {
                    config: AltoConfig
                    gasPriceManager: GasPriceManager
                }),
                userOp,
                entryPoint,
                validate: true
            })

        test("eth_sendUserOperation adds the L2 part", async () => {
            const required = 1_337_864n + (await l2PvgComponent())

            await expect(
                send({ publicClient: makePublicClient(), userOp, overrides })
            ).rejects.toThrow(`required: ${required},`)
        })

        test("eth_estimateUserOperationGas adds the L2 part", async () => {
            const quoteOn = async (chainType: string) => {
                const { preVerificationGas } = await estimate({
                    publicClient: makePublicClient(),
                    userOp,
                    overrides: {
                        ...overrides,
                        config: { ...overrides.config, chainType }
                    }
                })
                return preVerificationGas
            }

            expect(
                (await quoteOn("etherlink")) - (await quoteOn("default"))
            ).toBe(await l2PvgComponent())
        })
    })

    test.each(methods)(
        "$method reads no state with the flags off",
        async ({ call }) => {
            const publicClient = makePublicClient()

            await call({
                publicClient,
                userOp: { ...withAuth(), preVerificationGas: 1_000_000n },
                overrides: { config: off }
            })

            expectNoStateReads(publicClient)
        }
    )

    test("eth_estimateUserOperationGas reads the state alongside the simulation", async () => {
        const events: string[] = []
        const slowly =
            <T>(name: string, value: T) =>
            async () => {
                events.push(`${name} started`)
                await setTimeout(10)
                events.push(`${name} ended`)
                return value
            }
        const publicClient = makePublicClient()
        publicClient.getBalance.mockImplementation(slowly("balance", 0n))
        publicClient.readContract.mockImplementation(slowly("deposit", 0n))

        await estimate({
            publicClient,
            userOp: withAuth(),
            overrides: { simulate: slowly("simulation", simulation) }
        })

        expect(events.slice(0, 3).sort()).toEqual([
            "balance started",
            "deposit started",
            "simulation started"
        ])
    })

    // The read fails before anything else is done, so a promise that nobody
    // waits for yet would surface as an unhandled rejection.
    test.each(methods)(
        "$method fails cleanly when a state read fails",
        async ({ call }) => {
            const publicClient = makePublicClient()
            publicClient.getBalance.mockRejectedValue(new Error("node is down"))
            const slowly = <T>(value: T) => setTimeout(10, value)
            const onUnhandledRejection = vi.fn()
            process.on("unhandledRejection", onUnhandledRejection)

            try {
                await expect(
                    call({
                        publicClient,
                        userOp: withAuth(),
                        overrides: {
                            config: { chainType: "etherlink" },
                            gasPriceManager: {
                                getHighestMaxFeePerGas: () => slowly(1n),
                                getGasPrice: () => slowly({ maxFeePerGas: 1n })
                            },
                            simulate: () => slowly(simulation)
                        }
                    })
                ).rejects.toThrow("node is down")
                await setTimeout(50)
            } finally {
                process.off("unhandledRejection", onUnhandledRejection)
            }

            expect(onUnhandledRejection).not.toHaveBeenCalled()
        }
    )

    // The quote trusts the authorization's nonce, so this check must run on
    // both paths, and its error must win over the quote's.
    test.each(methods)(
        "$method rejects an authorization with the wrong nonce",
        async ({ call }) => {
            // Anvil's first public test account.
            const account = privateKeyToAccount(
                "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
            )
            const eip7702Auth = await account.signAuthorization({
                address: delegate,
                chainId: 10,
                nonce: 0
            })
            const callAt = (nonce: number, preVerificationGas: bigint) =>
                call({
                    publicClient: makePublicClient({ nonce }),
                    userOp: {
                        ...plainOp,
                        sender: account.address,
                        preVerificationGas,
                        eip7702Auth
                    } as UserOperation,
                    overrides: {
                        config: { codeOverrideSupport: true },
                        validateEip7702Auth:
                            RpcHandler.prototype.validateEip7702Auth,
                        eip7702CodeCache: new Map([[delegate, true]])
                    }
                })

            await expect(callAt(1, 0n)).rejects.toThrow(
                "The nonce does not match the userOperation sender address"
            )
            await expect(callAt(0, 1_000_000n)).resolves.toBeDefined()
        }
    )
})

describe("getL2PvgComponent on Abstract", () => {
    const l2Component = (config: AltoConfig, userOp = bigOp) =>
        getL2PvgComponent({
            config: {
                ...config,
                chainType: "abstract",
                publicClient: { chain: { id: 2741 } }
            } as unknown as AltoConfig,
            userOp,
            entryPoint,
            gasPriceManager: {
                getBaseFee: async () => 1_000_000_000n,
                abstractManager: {
                    getMinPubdataPrice: async () => 20_000_000_000n
                }
            } as unknown as GasPriceManager,
            validate: true
        })

    // Its formula multiplies the base cost by eight.
    test("ignores the calldata floor and Glamsterdam flags", async () => {
        expect(await l2Component(eip7623)).toBe(await l2Component(off))
        expect(await l2Component(eip7976)).toBe(await l2Component(off))

        // This publicClient has no state reads, so one would throw.
        const eip2780 = { ...off, supportsEip2780: true } as AltoConfig
        expect(await l2Component(eip2780, withAuth())).toBe(
            await l2Component(off, withAuth())
        )
        const eip8037 = { ...off, supportsEip8037: true } as AltoConfig
        expect(await l2Component(eip8037)).toBe(await l2Component(off))
    })
})
