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
import { filterOpsAndEstimateGas } from "./filterOpsAndEstimateGas"
import { getEthCallSender } from "./senderManager"

const EXECUTOR = "0x1111111111111111111111111111111111111111" as Address
const OTHER_EXECUTOR = "0x2222222222222222222222222222222222222222" as Address
const ENTRYPOINT = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789" as Address
const SIMULATION = "0x3333333333333333333333333333333333333333" as Address
const UTILITY = "0x4444444444444444444444444444444444444444" as Address
const USER_OP_HASH = `0x${"ab".repeat(32)}` as Hex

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

const encodeResult = (rejected: { userOpHash: Hex; revertReason: Hex }[]) =>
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
        [{ gasUsed: 200_000n, balanceChange: 1n, rejectedUserOps: rejected }]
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
        supportsEip7976 = false
    }: {
        rpcGasEstimate?: boolean
        executorPrivateKeys?: { address: Address }[]
        estimateGas?: (args: EstimateGasArgs) => unknown
        supportsEip7976?: boolean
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
        supportsEip7976,
        supportsEip2780: false,
        supportsEip8037: false,
        transactionGasStipend: 21_000n,
        calldataZeroByteGas: 4n,
        calldataNonZeroByteGas: 16n,
        eip7623FloorPerTokenGas: 10n,
        eip7623TokensPerNonzeroByte: 4n,
        eip7976FloorPerTokenGas: 16n,
        eip7976FloorPerByteGas: 64n,
        publicClient: { call: vi.fn(call), estimateGas }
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

        expect(result.status).toBe("all_ops_rejected")
        expect(result.rejectedUserOps[0].userOpHash).toBe(USER_OP_HASH)
        expect(result.rejectedUserOps[0].reason).toContain("AA33")
    })

    it("returns undefined sender when no executor keys are configured", () => {
        const config = { executorPrivateKeys: [] } as unknown as AltoConfig

        expect(getEthCallSender({ config })).toBeUndefined()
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
            supportsEip7976: true
        })

        const result = await run(config, [bigOp])

        expect(result).toMatchObject({
            status: "success",
            bundleGasLimit: 1_407_176n
        })
    })
})
