import { http, createPublicClient, createWalletClient } from "viem"
import { mnemonicToAccount } from "viem/accounts"
import { foundry } from "viem/chains"
import {
    BASE_EIP7702_PROXY_CREATECALL,
    BASE_EIP7702_PROXY_DEFAULT_RECEIVER_CREATECALL,
    BASE_EIP7702_PROXY_NONCE_TRACKER_CREATECALL,
    BASE_EIP7702_PROXY_SIMPLE_7702_ACCOUNT_VALIDATOR_V08_CREATECALL,
    BASE_EIP7702_PROXY_SIMPLE_7702_ACCOUNT_VALIDATOR_V09_CREATECALL,
    ENTRY_POINT_V06_CREATECALL,
    ENTRY_POINT_V07_CREATECALL,
    ENTRY_POINT_V08_CREATECALL,
    ENTRY_POINT_V09_CREATECALL,
    SIMPLE_7702_ACCOUNT_IMPLEMENTATION_V06_CREATECALL,
    SIMPLE_7702_ACCOUNT_IMPLEMENTATION_V07_CREATECALL,
    SIMPLE_7702_ACCOUNT_IMPLEMENTATION_V08_CREATECALL,
    SIMPLE_7702_ACCOUNT_IMPLEMENTATION_V09_CREATECALL,
    SIMPLE_ACCOUNT_FACTORY_V06_CREATECALL,
    SIMPLE_ACCOUNT_FACTORY_V07_CREATECALL,
    SIMPLE_ACCOUNT_FACTORY_V08_CREATECALL,
    SIMPLE_ACCOUNT_FACTORY_V09_CREATECALL
} from "./constants.js"

const DETERMINISTIC_DEPLOYER = "0x4e59b44847b379578588920ca78fbf26c0b4956c"

export async function setupContracts({
    anvilRpc,
    gas = 15_000_000n
}: {
    anvilRpc: string
    // Amsterdam (EIP-8037) charges code deposit as state gas, so deploys
    // there need a much higher gas limit
    gas?: bigint
}) {
    const walletClient = createWalletClient({
        account: mnemonicToAccount(
            "test test test test test test test test test test test junk"
        ),
        chain: foundry,
        transport: http(anvilRpc)
    })
    const client = createPublicClient({
        transport: http(anvilRpc),
        pollingInterval: 100
    })

    const deployments = [
        [
            SIMPLE_7702_ACCOUNT_IMPLEMENTATION_V09_CREATECALL,
            "0xa46cc63eBF4Bd77888AA327837d20b23A63a56B5"
        ],
        [
            SIMPLE_7702_ACCOUNT_IMPLEMENTATION_V08_CREATECALL,
            "0xe6Cae83BdE06E4c305530e199D7217f42808555B"
        ],
        [
            SIMPLE_7702_ACCOUNT_IMPLEMENTATION_V07_CREATECALL,
            "0xf3F57446bEC27F6531EFF3Da2B917ebA8F9BA49c"
        ],
        [
            SIMPLE_7702_ACCOUNT_IMPLEMENTATION_V06_CREATECALL,
            "0x90c7Fc0Fe4F0188E61C131d5dB7aCa03a684a2fB"
        ],
        [
            ENTRY_POINT_V09_CREATECALL,
            "0x433709009b8330fda32311df1c2afa402ed8d009"
        ],
        [
            SIMPLE_ACCOUNT_FACTORY_V09_CREATECALL,
            "0xf4a7018fdbf22804526ec4b77dce4f9b0d27a395"
        ],
        [
            ENTRY_POINT_V08_CREATECALL,
            "0x4337084d9e255ff0702461cf8895ce9e3b5ff108"
        ],
        [
            SIMPLE_ACCOUNT_FACTORY_V08_CREATECALL,
            "0x13E9ed32155810FDbd067D4522C492D6f68E5944"
        ],
        [
            ENTRY_POINT_V07_CREATECALL,
            "0x0000000071727De22E5E9d8BAf0edAc6f37da032"
        ],
        [
            SIMPLE_ACCOUNT_FACTORY_V07_CREATECALL,
            "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985"
        ],
        [
            ENTRY_POINT_V06_CREATECALL,
            "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789"
        ],
        [
            SIMPLE_ACCOUNT_FACTORY_V06_CREATECALL,
            "0x9406Cc6185a346906296840746125a0E44976454"
        ],
        [
            BASE_EIP7702_PROXY_NONCE_TRACKER_CREATECALL,
            "0x5ABb791E1C8EE1D023079a65874Dd4EB87b206e9"
        ],
        [
            BASE_EIP7702_PROXY_DEFAULT_RECEIVER_CREATECALL,
            "0x451A6E4cE172136Dc766249cf32a4EBD63f93E7C"
        ],
        [
            BASE_EIP7702_PROXY_CREATECALL,
            "0x5b10769570856Ee76EE54A463e97fCB7D20314fa"
        ],
        [
            BASE_EIP7702_PROXY_SIMPLE_7702_ACCOUNT_VALIDATOR_V08_CREATECALL,
            "0xdf21d27991F8F4a0D1526308f620A75d1185e7a3"
        ],
        [
            BASE_EIP7702_PROXY_SIMPLE_7702_ACCOUNT_VALIDATOR_V09_CREATECALL,
            "0xA4d83818BD131FACa06ABC090617930b1df2AE53"
        ]
    ] as const

    // Keep deployments sequential: Anvil automines on arrival and parallel
    // submissions can leave later nonces queued without another block trigger.
    for (const [data, address] of deployments) {
        const hash = await walletClient.sendTransaction({
            to: DETERMINISTIC_DEPLOYER,
            data,
            gas
        })
        const receipt = await client.waitForTransactionReceipt({
            hash,
            timeout: 30_000
        })
        const code = await client.getCode({ address })
        if (receipt.status !== "success" || !code || code === "0x") {
            throw new Error(`Test contract deployment failed: ${address}`)
        }
    }
}
