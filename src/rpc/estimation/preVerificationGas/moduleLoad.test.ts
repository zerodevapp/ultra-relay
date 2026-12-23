import { expect, test, vi } from "vitest"

// Loading ./index reaches utils/logger, which builds a Logtail transport at
// module load when BETTER_STACK_TOKEN is set.
vi.hoisted(() => {
    process.env.BETTER_STACK_TOKEN = ""
})

// filterOpsAndEstimateGas imports this folder, so loading it from here is a cycle.
vi.mock("../../../executor/filterOpsAndEstimateGas", () => {
    throw new Error("preVerificationGas must not load filterOpsAndEstimateGas")
})

test("loads without filterOpsAndEstimateGas", async () => {
    const { getSerializedHandleOpsTx } = await import("./index")
    expect(getSerializedHandleOpsTx).toBeTypeOf("function")
})
