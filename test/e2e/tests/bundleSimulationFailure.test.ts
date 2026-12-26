import { type IncomingMessage, createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { text } from "node:stream/consumers"
import { pimlicoSimulationsAbi } from "@alto/types"
import {
    type Address,
    type Hex,
    decodeFunctionData,
    getAbiItem,
    slice,
    toFunctionSelector,
    zeroAddress
} from "viem"
import type { EntryPointVersion } from "viem/account-abstraction"
import { afterAll, beforeAll, expect, inject, test, vi } from "vitest"
import { startAltoWithFlags } from "../src/utils/altoInstance.js"
import {
    beforeEachCleanUp,
    getPimlicoClient,
    getSmartAccountClient,
    setBundlingMode
} from "../src/utils/index.js"

const VERSIONS: EntryPointVersion[] = ["0.6", "0.7", "0.8", "0.9"]

const FILTER_OPS_SELECTORS = (
    ["filterOps06", "filterOps07", "filterOps08", "filterOps09"] as const
).map((name) =>
    toFunctionSelector(getAbiItem({ abi: pimlicoSimulationsAbi, name }))
)

// The senders of the userOps in a bundle simulation, undefined for any other
// request.
const getSimulatedSenders = ({
    method,
    params
}: {
    method: string
    params: [{ data?: Hex }]
}): Address[] | undefined => {
    const data = method === "eth_call" ? params[0].data : undefined
    if (!(data && FILTER_OPS_SELECTORS.includes(slice(data, 0, 4)))) {
        return undefined
    }
    const { args } = decodeFunctionData({ abi: pimlicoSimulationsAbi, data })
    const [userOps] = args as unknown as [{ sender: Address }[]]
    return userOps.map(({ sender }) => sender)
}

// Forwards every request to the test chain. Once armed, it answers the next
// bundle simulation with an error instead.
const startProxy = async (anvilRpc: string) => {
    let armed = false
    const failedSimulations: Address[][] = []

    const answer = async (request: IncomingMessage): Promise<string> => {
        const body = await text(request)
        const rpcRequest = JSON.parse(body)
        const senders = armed ? getSimulatedSenders(rpcRequest) : undefined
        if (senders) {
            armed = false
            failedSimulations.push(senders)
            return JSON.stringify({
                jsonrpc: "2.0",
                id: rpcRequest.id,
                error: { code: -32000, message: "simulation failed" }
            })
        }
        const response = await fetch(anvilRpc, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body
        })
        return await response.text()
    }

    const server = createServer((request, response) => {
        answer(request).then(
            (body) => {
                response.setHeader("content-type", "application/json")
                response.end(body)
            },
            () => response.destroy()
        )
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo

    return {
        url: `http://127.0.0.1:${port}`,
        failedSimulations,
        failNextSimulation: () => {
            armed = true
        },
        stop: async () => {
            server.closeAllConnections()
            await new Promise((resolve) => server.close(resolve))
        }
    }
}

const anvilRpc = inject("anvilRpc")
let proxy: Awaited<ReturnType<typeof startProxy>>
let relay: Awaited<ReturnType<typeof startAltoWithFlags>>

beforeAll(async () => {
    proxy = await startProxy(anvilRpc)
    relay = await startAltoWithFlags({ anvilRpc: proxy.url, flags: {} })
}, 90_000)

afterAll(async () => {
    await relay?.stop()
    await proxy?.stop()
})

test.each(VERSIONS)(
    "%s: userOps are retried one by one after their bundle's simulation fails",
    async (entryPointVersion) => {
        const { altoRpc } = relay
        await beforeEachCleanUp({ anvilRpc, altoRpc })
        await setBundlingMode({ mode: "manual", altoRpc })
        const clients = await Promise.all(
            [1, 2, 3].map(() =>
                getSmartAccountClient({ entryPointVersion, anvilRpc, altoRpc })
            )
        )
        const hashes = await Promise.all(
            clients.map((client) =>
                client.sendUserOperation({
                    calls: [{ to: zeroAddress, data: "0x", value: 0n }],
                    maxFeePerGas: 0n,
                    maxPriorityFeePerGas: 0n
                })
            )
        )

        proxy.failedSimulations.length = 0
        proxy.failNextSimulation()
        await setBundlingMode({ mode: "auto", altoRpc })

        const pimlicoClient = getPimlicoClient({ entryPointVersion, altoRpc })
        await vi.waitFor(
            async () => {
                const results = await Promise.all(
                    hashes.map((hash) =>
                        pimlicoClient.getUserOperationStatus({ hash })
                    )
                )
                expect(results.map(({ status }) => status)).toEqual([
                    "included",
                    "included",
                    "included"
                ])
            },
            { timeout: 20_000, interval: 100 }
        )

        const receipts = await Promise.all(
            hashes.map((hash) =>
                pimlicoClient.getUserOperationReceipt({ hash })
            )
        )
        expect(receipts.map(({ success }) => success)).toEqual([
            true,
            true,
            true
        ])
        expect(
            new Set(receipts.map(({ receipt }) => receipt.transactionHash)).size
        ).toBe(3)

        // One simulation failed, and it held all three userOps.
        const senders = clients.map(({ account }) => account.address)
        expect(
            proxy.failedSimulations.map((failed) => [...failed].sort())
        ).toEqual([senders.sort()])
    }
)
