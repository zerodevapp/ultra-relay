import { type Address, parseEther } from "viem"
import { entryPoint07Abi } from "viem/account-abstraction"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { foundry } from "viem/chains"
import { setupContracts } from "../../deploy-contracts/index.js"
import { deployPaymaster } from "../testPaymaster.js"
import { getAnvilWalletClient, getPublicClient } from "./index.js"
import { getPort, startProcess } from "./processes.js"

const WRONG_ANVIL =
    "The Glamsterdam tests need Foundry v1.11.0 or later. Install it separately and set AMSTERDAM_ANVIL_BIN to its anvil binary."

// EIP-2780: what a zero-value transfer to an existing account costs. It is
// 21,000 under the older rules.
const PLAIN_TRANSFER_GAS = 15_000n

// What an EIP-7702 authorization for an account that does not exist adds. Anvil
// 1.9 charges it, but its estimate is 183,600 too low, which breaks relays with
// rpc-gas-estimate.
const NEW_ACCOUNT_AUTHORIZATION_GAS = 235_606n

const assertEstimate = (name: string, gas: bigint, expected: bigint) => {
    if (gas !== expected) {
        throw new Error(WRONG_ANVIL, {
            cause: new Error(
                `This Anvil estimates ${gas} gas for ${name}, expected ${expected}`
            )
        })
    }
}

const assertAmsterdamGasRules = async (anvilRpc: string) => {
    const publicClient = getPublicClient(anvilRpc)
    const [account, to] = [0, 1].map(
        (addressIndex) =>
            getAnvilWalletClient({ addressIndex, anvilRpc }).account.address
    )
    const transfer = { account, to, value: 0n }
    assertEstimate(
        "a plain transfer",
        await publicClient.estimateGas(transfer),
        PLAIN_TRANSFER_GAS
    )

    const authorization = await privateKeyToAccount(
        generatePrivateKey()
    ).signAuthorization({
        chainId: foundry.id,
        nonce: 0,
        contractAddress: to
    })
    assertEstimate(
        "a transfer with an authorization for a new account",
        await publicClient.estimateGas({
            ...transfer,
            authorizationList: [authorization]
        }),
        PLAIN_TRANSFER_GAS + NEW_ACCOUNT_AUTHORIZATION_GAS
    )
}

// Starts an extra Anvil on the Amsterdam (Glamsterdam) hardfork with the
// ERC-4337 contracts deployed.
// diverges from upstream #780: takes its own Anvil binary, where upstream moves
// everything to one newer Foundry. Ours also builds the contracts, and its
// version changes their addresses, see ADR 0009
export const startAmsterdamChain = async (): Promise<{
    anvilRpc: string
    stop: () => Promise<void>
}> => {
    const port = await getPort()
    const anvilRpc = `http://127.0.0.1:${port}`
    const stop = await startProcess({
        command: process.env.AMSTERDAM_ANVIL_BIN ?? "anvil",
        args: [
            "--host",
            "127.0.0.1",
            "--port",
            String(port),
            "--chain-id",
            "31337",
            "--hardfork",
            "amsterdam",
            "--code-size-limit",
            "1000000",
            "--gas-limit",
            "1000000000"
        ],
        readyMessage: "Listening on"
    }).catch((cause) => {
        throw new Error(WRONG_ANVIL, { cause })
    })
    try {
        await assertAmsterdamGasRules(anvilRpc)
        await setupContracts({ anvilRpc, gas: 200_000_000n })
    } catch (error) {
        await stop()
        throw error
    }
    return { anvilRpc, stop }
}

// Funds an EntryPoint deposit and returns once it is mined.
export const depositTo = async ({
    anvilRpc,
    entryPoint,
    account
}: {
    anvilRpc: string
    entryPoint: Address
    account: Address
}) => {
    const hash = await getAnvilWalletClient({
        addressIndex: 0,
        anvilRpc
    }).writeContract({
        address: entryPoint,
        abi: entryPoint07Abi,
        functionName: "depositTo",
        args: [account],
        value: parseEther("100")
    })
    const { status } = await getPublicClient(
        anvilRpc
    ).waitForTransactionReceipt({ hash })
    if (status !== "success") {
        throw new Error(`Deposit for ${account} failed`)
    }
}

// diverges from upstream #780: waits for the paymaster. Anvil 1.11 returns a
// transaction's hash before mining it, and deployPaymaster does not wait. The
// same wallet sends the deposit, so once that is mined the paymaster's own
// transactions are too, see ADR 0009
export const deployFundedPaymaster = async ({
    anvilRpc,
    entryPoint
}: {
    anvilRpc: string
    entryPoint: Address
}): Promise<Address> => {
    const paymaster = await deployPaymaster({ anvilRpc, entryPoint })
    await depositTo({ anvilRpc, entryPoint, account: paymaster })
    return paymaster
}
