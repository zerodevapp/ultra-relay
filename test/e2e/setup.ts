import type { GlobalSetupContext } from "vitest/node"
import altoConfig from "./alto-config.json" with { type: "json" }
import { setupContracts } from "./deploy-contracts/index.js"
import { startAlto } from "./src/utils/altoInstance.js"
import { getPort, startProcess } from "./src/utils/processes.js"

export default async function setup({ provide }: GlobalSetupContext) {
    const anvilPort = await getPort()
    const anvilRpc = `http://127.0.0.1:${anvilPort}`
    const stopAnvil = await startProcess({
        command: "anvil",
        args: [
            "--host",
            "127.0.0.1",
            "--port",
            String(anvilPort),
            "--chain-id",
            "31337",
            "--hardfork",
            "prague",
            "--code-size-limit",
            "1000000",
            "--gas-limit",
            "30000000"
        ],
        readyMessage: "Listening on"
    })
    try {
        await setupContracts({ anvilRpc })
        const { altoRpc, stop: stopAlto } = await startAlto({
            anvilRpc,
            config: altoConfig
        })
        provide("anvilRpc", anvilRpc)
        provide("altoRpc", altoRpc)
        return async () => {
            try {
                await stopAlto()
            } finally {
                await stopAnvil()
            }
        }
    } catch (error) {
        await stopAnvil()
        throw error
    }
}

declare module "vitest" {
    export interface ProvidedContext {
        anvilRpc: string
        altoRpc: string
    }
}
