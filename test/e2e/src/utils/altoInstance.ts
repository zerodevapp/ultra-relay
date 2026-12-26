import { fileURLToPath } from "node:url"
import {
    http,
    type Address,
    type Hex,
    createTestClient,
    parseEther,
    toHex
} from "viem"
import { mnemonicToAccount } from "viem/accounts"
import { foundry } from "viem/chains"
import altoConfig from "../../alto-config.json" with { type: "json" }
import { getPort, startProcess } from "./processes.js"

const sourceDirectory = fileURLToPath(
    new URL("../../../../src/", import.meta.url)
)

// Anvil funds accounts 0 to 9 of its mnemonic, and the main test relay uses 0
// to 5. Every relay started here takes the next three.
// diverges from upstream #780: upstream gives every extra relay accounts 7 to
// 9, so two of them on one chain can race for a wallet's nonce, see ADR 0009
const WALLETS_PER_RELAY = 3
let nextAddressIndex = 10

const takeWallet = async (
    anvilRpc: string
): Promise<{ address: Address; privateKey: Hex }> => {
    const account = mnemonicToAccount(
        "test test test test test test test test test test test junk",
        { addressIndex: nextAddressIndex++ }
    )
    const { privateKey } = account.getHdKey()
    if (!privateKey) {
        throw new Error("Unable to derive a test wallet")
    }
    await createTestClient({
        chain: foundry,
        mode: "anvil",
        transport: http(anvilRpc)
    }).setBalance({ address: account.address, value: parseEther("10000") })
    return { address: account.address, privateKey: toHex(privateKey) }
}

export const startAlto = async ({
    anvilRpc,
    config,
    onOutput
}: {
    anvilRpc: string
    config: Record<string, unknown>
    onOutput?: (chunk: string) => void
}): Promise<{ altoRpc: string; stop: () => Promise<void> }> => {
    const port = await getPort()
    const envConfig = Object.fromEntries(
        Object.entries(config).map(([key, value]) => [
            `ALTO_${key.toUpperCase().replace(/-/g, "_")}`,
            String(value)
        ])
    )
    const stop = await startProcess({
        command: "tsx",
        args: [
            "--tsconfig",
            `${sourceDirectory}tsconfig.json`,
            `${sourceDirectory}cli/alto.ts`,
            "run"
        ],
        readyMessage: "Server listening at",
        env: {
            ...envConfig,
            ALTO_RPC_URL: anvilRpc,
            ALTO_PORT: String(port)
        },
        onOutput
    })
    return { altoRpc: `http://127.0.0.1:${port}`, stop }
}

// Starts an extra relay with alto-config.json plus the given flags.
export const startAltoWithFlags = async ({
    anvilRpc,
    flags
}: {
    anvilRpc: string
    flags: Record<string, unknown>
}): Promise<{
    altoRpc: string
    executors: Address[]
    logs: () => string
    stop: () => Promise<void>
}> => {
    const [utility, ...executors] = await Promise.all(
        Array.from({ length: WALLETS_PER_RELAY }, () => takeWallet(anvilRpc))
    )
    let output = ""
    const { altoRpc, stop } = await startAlto({
        anvilRpc,
        config: {
            ...altoConfig,
            "utility-private-key": utility.privateKey,
            "executor-private-keys": executors
                .map(({ privateKey }) => privateKey)
                .join(","),
            ...flags
        },
        onOutput: (chunk) => {
            output += chunk
        }
    })
    return {
        altoRpc,
        executors: executors.map(({ address }) => address),
        logs: () => output,
        stop
    }
}
