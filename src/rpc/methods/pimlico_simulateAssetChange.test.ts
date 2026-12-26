import {
    type UserOperation,
    type UserOperation06,
    type UserOperation07,
    pimlicoSimulationsAbi
} from "@alto/types"
import {
    createPublicClient,
    custom,
    decodeFunctionData,
    encodeFunctionResult
} from "viem"
import {
    entryPoint06Address,
    entryPoint07Address,
    entryPoint08Address
} from "viem/account-abstraction"
import { describe, expect, test, vi } from "vitest"
import type { RpcHandler } from "../rpcHandler"
import { pimlicoSimulateAssetChangeHandler } from "./pimlico_simulateAssetChange"

// Importing the handler reaches utils/logger, which builds a Logtail transport
// at module load when BETTER_STACK_TOKEN is set.
vi.hoisted(() => {
    process.env.BETTER_STACK_TOKEN = ""
})

const ADDRESS = "0x1111111111111111111111111111111111111111"

const userOp06: UserOperation06 = {
    sender: ADDRESS,
    nonce: 0n,
    initCode: "0x",
    callData: "0xdeadbeef",
    callGasLimit: 9_000n,
    verificationGasLimit: 100_000n,
    preVerificationGas: 0n,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas: 0n,
    paymasterAndData: "0x",
    signature: "0x"
}

const userOp07: UserOperation07 = {
    sender: ADDRESS,
    nonce: 0n,
    factory: null,
    factoryData: null,
    callData: "0xdeadbeef",
    callGasLimit: 9_000n,
    verificationGasLimit: 100_000n,
    preVerificationGas: 0n,
    maxFeePerGas: 0n,
    maxPriorityFeePerGas: 0n,
    paymaster: null,
    paymasterVerificationGasLimit: null,
    paymasterPostOpGasLimit: null,
    paymasterData: null,
    signature: "0x"
}

const versions: {
    functionName: string
    userOp: UserOperation
    entryPoint: `0x${string}`
}[] = [
    {
        functionName: "simulateAssetChange06",
        userOp: userOp06,
        entryPoint: entryPoint06Address
    },
    {
        functionName: "simulateAssetChange07",
        userOp: userOp07,
        entryPoint: entryPoint07Address
    },
    {
        functionName: "simulateAssetChange08",
        userOp: userOp07,
        entryPoint: entryPoint08Address
    }
]

describe.each(versions)(
    "$functionName simulation gas",
    ({ functionName, userOp, entryPoint }) => {
        // The transaction the node receives in eth_call. The node answers with
        // an empty list of asset changes.
        const simulatedTransaction = async (
            fixedGasLimitForEstimation: bigint | undefined
        ) => {
            const request = vi.fn().mockResolvedValue(
                encodeFunctionResult({
                    abi: pimlicoSimulationsAbi,
                    functionName: "simulateAssetChange06",
                    result: []
                })
            )

            const result = await pimlicoSimulateAssetChangeHandler.handler({
                rpcHandler: {
                    logger: { child: () => ({}) },
                    config: {
                        publicClient: createPublicClient({
                            transport: custom({ request }, { retryCount: 0 })
                        }),
                        pimlicoSimulationContract: ADDRESS,
                        entrypointSimulationContractV7: ADDRESS,
                        entrypointSimulationContractV8: ADDRESS,
                        codeOverrideSupport: false,
                        balanceOverride: false,
                        fixedGasLimitForEstimation
                    }
                } as unknown as RpcHandler,
                params: [userOp, entryPoint, { addresses: [], tokens: [] }],
                apiVersion: "v2"
            })

            expect(result).toEqual([])
            expect(request).toHaveBeenCalledTimes(1)
            const [{ method, params }] = request.mock.calls[0]
            expect(method).toBe("eth_call")
            expect(
                decodeFunctionData({
                    abi: pimlicoSimulationsAbi,
                    data: params[0].data
                }).functionName
            ).toBe(functionName)
            return params[0]
        }

        test("carries fixed-gas-limit-for-estimation", async () => {
            const transaction = await simulatedTransaction(16_777_216n)

            expect(transaction.gas).toBe("0x1000000")
        })

        test("carries no gas when the limit is not set", async () => {
            const transaction = await simulatedTransaction(undefined)

            expect(transaction).not.toHaveProperty("gas")
        })
    }
)
