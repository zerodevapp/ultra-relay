import type { GasPriceManager } from "@alto/handlers"
import type { UserOperation } from "@alto/types"
import pino from "pino"
import { type Address, type Hex, concat, toHex, zeroAddress } from "viem"
import { describe, expect, test, vi } from "vitest"
import type { AltoConfig } from "../../../createConfig"
import { ethEstimateUserOperationGasHandler } from "../../methods/eth_estimateUserOperationGas"
import { addToMempoolIfValid } from "../../methods/eth_sendUserOperation"
import type { RpcHandler } from "../../rpcHandler"
import { encodeUserOp } from "./encodeUserOp"
import { calcExecutionPvgComponent, calcL2PvgComponent } from "./index"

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

    test("charges 64 gas for every byte", async () => {
        expect(encoded.length).toBe(20_576)
        expect(await quote({ config: eip7976 })).toBe(1_335_864n)
        expect(21_000n + 64n * 20_576n - usedGas).toBe(1_335_864n)
    })

    test("wins over EIP-7623 when both are on", async () => {
        expect(await quote({ config: eip7976, supportsEip7623: true })).toBe(
            1_335_864n
        )
    })

    test("keeps the EIP-7623 quote with the flag off", async () => {
        expect(await quote({ config: off, supportsEip7623: true })).toBe(
            21_000n + 10n * tokens - usedGas
        )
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

const withAuth = (address: Address = delegate): UserOperation => ({
    ...plainOp,
    eip7702Auth: {
        address,
        chainId: 1,
        nonce: 0,
        r: `0x${"01".repeat(32)}`,
        s: `0x${"02".repeat(32)}`,
        yParity: 0
    }
})

type AccountState = { code?: Hex; nonce?: number; balance?: bigint }

const makePublicClient = ({
    code,
    nonce = 0,
    balance = 0n
}: AccountState = {}) => ({
    getCode: vi.fn(async (_args: { address: Address }) => code),
    getTransactionCount: vi.fn(async (_args: { address: Address }) => nonce),
    getBalance: vi.fn(async (_args: { address: Address }) => balance)
})

type MockPublicClient = ReturnType<typeof makePublicClient>

const withClient = (
    publicClient: MockPublicClient,
    supportsEip2780 = true
): AltoConfig =>
    ({ ...off, supportsEip2780, publicClient }) as unknown as AltoConfig

const expectNoStateReads = (publicClient: MockPublicClient) => {
    for (const read of Object.values(publicClient)) {
        expect(read).not.toHaveBeenCalled()
    }
}

describe("calcExecutionPvgComponent with EIP-2780", () => {
    // Each account state carries one signal only, so that ignoring any of them
    // changes a result.
    const cases: {
        name: string
        state: AccountState
        authDelegate?: Address
        gas: bigint
    }[] = [
        {
            name: "an account that does not exist",
            state: {},
            gas: 235_606n
        },
        {
            name: "a funded account with nonce 0",
            state: { balance: 1n },
            gas: 52_006n
        },
        {
            name: "an existing account without a delegate",
            state: { nonce: 1, code: "0x" },
            gas: 52_006n
        },
        {
            name: "an account that is already delegated",
            state: { code: concat(["0xef0100", delegate]) },
            gas: 16_816n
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
            state: { code: "0x6080604052" },
            gas: 52_006n
        }
    ]

    test.each(cases)(
        "adds $gas gas for $name",
        async ({ state, authDelegate, gas }) => {
            const publicClient = makePublicClient(state)
            const config = withClient(publicClient)

            const authorized = await quote({
                config,
                userOp: withAuth(authDelegate)
            })

            expect(
                authorized - (await quote({ config, userOp: plainOp }))
            ).toBe(gas)
            for (const read of Object.values(publicClient)) {
                expect(read.mock.calls).toEqual([[{ address: sender }]])
            }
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

        expect(await quote({ config, userOp })).toBe(1_335_864n)
    })

    test("reads no state for a userOp without an authorization", async () => {
        const publicClient = makePublicClient()

        await quote({ config: withClient(publicClient), userOp: plainOp })

        expectNoStateReads(publicClient)
    })

    test("adds 25,000 gas and reads no state with the flag off", async () => {
        const publicClient = makePublicClient()
        const config = withClient(publicClient, false)

        const authorized = await quote({ config, userOp: withAuth() })

        expect(authorized - (await quote({ config, userOp: plainOp }))).toBe(
            25_000n
        )
        expectNoStateReads(publicClient)
    })

    test("fails when a state read fails", async () => {
        const publicClient = makePublicClient()
        publicClient.getBalance.mockRejectedValue(new Error("node is down"))

        await expect(
            quote({ config: withClient(publicClient), userOp: withAuth() })
        ).rejects.toThrow("node is down")
    })
})

// Both methods add the quote to another number. If eth_sendUserOperation did not
// await it, the comparison with preVerificationGas would always be false, and
// any preVerificationGas would pass.
describe("the RPC methods charge the EIP-2780 authorization", () => {
    const entryPoint: Address = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789"
    const pass = async () => [true, ""]

    const makeRpcHandler = (publicClient: MockPublicClient) =>
        ({
            config: {
                ...withClient(publicClient),
                chainId: 10,
                chainType: "default",
                simulationCallGasLimit: 1_000_000n,
                simulationVerificationGasLimit: 1_000_000n,
                paymasterGasLimitMultiplier: 100n,
                v6PreVerificationGasLimitMultiplier: 100n,
                dangerousSkipUserOperationValidation: true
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
                getExecutionResult: async () => ({
                    result: "success",
                    data: {
                        callGasLimit: 100_000n,
                        verificationGasLimit: 100_000n,
                        executionResult: { preOpGas: 100_000n, paid: 200_000n }
                    }
                }),
                validateHandleOp: async ({
                    userOp
                }: { userOp: UserOperation }) => userOp
            }
        }) as unknown as RpcHandler

    const send = ({
        publicClient,
        userOp,
        apiVersion = "v2",
        boost = false
    }: {
        publicClient: MockPublicClient
        userOp: UserOperation
        apiVersion?: "v1" | "v2"
        boost?: boolean
    }) =>
        addToMempoolIfValid({
            rpcHandler: makeRpcHandler(publicClient),
            userOp,
            entryPoint,
            apiVersion,
            boost
        })

    test("eth_sendUserOperation rejects one gas below the quote", async () => {
        const publicClient = makePublicClient()
        const required = await quote({
            config: withClient(publicClient),
            userOp: withAuth()
        })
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

    test("eth_estimateUserOperationGas quotes it", async () => {
        const estimate = async (userOp: UserOperation) => {
            const result = await ethEstimateUserOperationGasHandler.handler({
                rpcHandler: makeRpcHandler(makePublicClient()),
                params: [userOp, entryPoint],
                apiVersion: "v2"
            })
            return result.preVerificationGas
        }

        expect((await estimate(withAuth())) - (await estimate(plainOp))).toBe(
            235_606n
        )
    })
})

describe("calcL2PvgComponent on Abstract", () => {
    const l2Component = (config: AltoConfig, userOp = bigOp) =>
        calcL2PvgComponent({
            config: {
                ...config,
                chainType: "abstract",
                publicClient: { chain: { id: 2741 } }
            } as unknown as AltoConfig,
            userOp,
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

        // This publicClient has no state reads, so one would throw.
        const eip2780 = { ...off, supportsEip2780: true } as AltoConfig
        expect(await l2Component(eip2780, withAuth())).toBe(
            await l2Component(off, withAuth())
        )
    })
})
