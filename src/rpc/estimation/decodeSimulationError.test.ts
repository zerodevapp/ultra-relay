import type { Logger } from "@alto/utils"
import { ContractFunctionRevertedError, encodeErrorResult } from "viem"
import { expect, it } from "vitest"
import { decodeSimulateHandleOpError, simulationErrors } from "./utils"

const logger = { warn() {} } as unknown as Logger

it("raises a typed internal error when a simulation response cannot be decoded", () => {
    expect(() =>
        decodeSimulateHandleOpError(new Error("unparseable response"), logger)
    ).toThrow(
        expect.objectContaining({
            code: -32603,
            data: { faultOrigin: "relay_simulation" }
        })
    )
})

it("keeps a decoded paymaster funding rejection as a validation result", () => {
    const error = new ContractFunctionRevertedError({
        abi: simulationErrors,
        functionName: "simulateValidation",
        data: encodeErrorResult({
            abi: simulationErrors,
            errorName: "FailedOp",
            args: [0n, "AA31 paymaster deposit too low"]
        })
    })
    expect(decodeSimulateHandleOpError(error, logger)).toEqual({
        result: "failed",
        data: "AA31 paymaster deposit too low",
        code: -32500
    })
})
