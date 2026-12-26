import type { SenderManager } from "@alto/executor"
import type { GasPriceManager } from "@alto/handlers"
import type { UserOperation06, UserOperation07 } from "@alto/types"
import type { Metrics } from "@alto/utils"
import { createPublicClient, custom } from "viem"
import {
    entryPoint06Address,
    entryPoint07Address
} from "viem/account-abstraction"
import { describe, expect, test, vi } from "vitest"
import type { AltoConfig } from "../../createConfig"
import { SafeValidator } from "./SafeValidator"

// Importing SafeValidator reaches utils/logger, which builds a Logtail
// transport at module load when BETTER_STACK_TOKEN is set.
vi.hoisted(() => {
    process.env.BETTER_STACK_TOKEN = ""
})

const PIMLICO_SIMULATIONS = "0x4bf0F8aa0456Fdd98aebd56825a6b5A5397495d9"

const userOp06: UserOperation06 = {
    sender: "0x1111111111111111111111111111111111111111",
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
    sender: "0x1111111111111111111111111111111111111111",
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

const traces = [
    {
        version: "0.6",
        to: entryPoint06Address,
        trace: (validator: SafeValidator) =>
            validator.getValidationResultWithTracerV06(
                userOp06,
                entryPoint06Address
            )
    },
    {
        version: "0.7",
        to: PIMLICO_SIMULATIONS,
        trace: (validator: SafeValidator) =>
            validator.getValidationResultWithTracerV07(
                userOp07,
                [],
                entryPoint07Address
            )
    }
]

describe.each(traces)(
    "SafeValidator $version trace simulation gas",
    ({ to, trace }) => {
        // The transaction the node receives in debug_traceCall. The node stops
        // there, because only the request matters here.
        const tracedTransaction = async (
            fixedGasLimitForEstimation: bigint | undefined
        ) => {
            const request = vi.fn().mockRejectedValue(new Error("node stopped"))
            const validator = new SafeValidator({
                config: {
                    getLogger: () => ({}),
                    publicClient: createPublicClient({
                        transport: custom({ request }, { retryCount: 0 })
                    }),
                    pimlicoSimulationContract: PIMLICO_SIMULATIONS,
                    entrypointSimulationContractV7:
                        "0x5069F06D5728aA9bDAD69C42AbfD8C1D62f8A6E9",
                    fixedGasLimitForEstimation
                } as unknown as AltoConfig,
                senderManager: {} as unknown as SenderManager,
                metrics: {} as unknown as Metrics,
                gasPriceManager: {} as unknown as GasPriceManager
            })

            await expect(trace(validator)).rejects.toThrow("node stopped")

            expect(request).toHaveBeenCalledTimes(1)
            const [{ method, params }] = request.mock.calls[0]
            expect(method).toBe("debug_traceCall")
            expect(params[0].to).toBe(to)
            return params[0]
        }

        test("carries fixed-gas-limit-for-estimation", async () => {
            const transaction = await tracedTransaction(16_777_216n)

            expect(transaction.gas).toBe("0x1000000")
        })

        test("carries no gas when the limit is not set", async () => {
            const transaction = await tracedTransaction(undefined)

            expect(transaction).not.toHaveProperty("gas")
        })
    }
)
