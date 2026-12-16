import { getEntryPointDepositOverride } from "@alto/rpc/estimation/utils"
import { pad, toHex } from "viem"
import {
    type EntryPointVersion,
    entryPoint07Abi
} from "viem/account-abstraction"
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts"
import { beforeEach, describe, expect, inject, test, vi } from "vitest"
import { getEntryPointAddress } from "../src/utils/entrypoint.js"
import {
    beforeEachCleanUp,
    getAnvilWalletClient,
    getPublicClient
} from "../src/utils/index.js"

// Importing src code reaches src/utils/logger, which builds a Logtail
// transport at module load when BETTER_STACK_TOKEN is set.
vi.hoisted(() => {
    process.env.BETTER_STACK_TOKEN = ""
})

// Boosted estimation lets an unfunded sender pass the prefund check by
// overriding the EntryPoint storage slot that getEntryPointDepositOverride
// computes. Reading that slot back from the deployed EntryPoint after a real
// depositTo catches a version whose deposits mapping moved, which would
// otherwise surface only as failed estimates for unfunded boosted userOps.
describe.each(["0.7", "0.8", "0.9"] as const)(
    "EntryPoint %s deposit slot",
    (entryPointVersion: EntryPointVersion) => {
        const anvilRpc = inject("anvilRpc")
        const altoRpc = inject("altoRpc")
        const entryPoint = getEntryPointAddress(entryPointVersion)
        const publicClient = getPublicClient(anvilRpc)

        beforeEach(async () => {
            await beforeEachCleanUp({ anvilRpc, altoRpc })
        })

        test("EntryPoint keeps deposits at the slot the boosted estimation overrides", async () => {
            const sender = privateKeyToAddress(generatePrivateKey())
            const amount = 123456789n

            const hash = await getAnvilWalletClient({
                addressIndex: 0,
                anvilRpc
            }).writeContract({
                address: entryPoint,
                abi: entryPoint07Abi,
                functionName: "depositTo",
                args: [sender],
                value: amount
            })
            const receipt = await publicClient.waitForTransactionReceipt({
                hash
            })
            expect(receipt.status).toBe("success")

            // From 0.7 on, DepositInfo.deposit is a full uint256 with its own
            // slot, so the slot holds exactly the deposited amount.
            expect(
                await publicClient.getStorageAt({
                    address: entryPoint,
                    slot: getEntryPointDepositOverride(sender).slot
                })
            ).toBe(pad(toHex(amount)))
        })
    }
)
