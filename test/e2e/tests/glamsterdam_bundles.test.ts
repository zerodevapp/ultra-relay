import {
    http,
    type Address,
    type Hash,
    type Hex,
    type TransactionReceipt,
    concat,
    createClient,
    createTestClient,
    decodeFunctionData,
    isAddressEqual,
    parseEther,
    parseEventLogs,
    rpcSchema,
    zeroAddress
} from "viem"
import {
    type EntryPointVersion,
    type UserOperationReceipt,
    entryPoint06Abi,
    entryPoint07Abi
} from "viem/account-abstraction"
import {
    generatePrivateKey,
    privateKeyToAccount,
    privateKeyToAddress
} from "viem/accounts"
import { foundry } from "viem/chains"
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest"
import { startAltoWithFlags } from "../src/utils/altoInstance.js"
import {
    deployFundedPaymaster,
    depositTo,
    startAmsterdamChain
} from "../src/utils/amsterdamChain.js"
import { getEntryPointAddress } from "../src/utils/entrypoint.js"
import {
    beforeEachCleanUp,
    getPimlicoClient,
    getPublicClient,
    getSimple7702AccountImplementationAddress,
    getSmartAccountClient
} from "../src/utils/index.js"

// What the bundles do on a chain with the Glamsterdam gas rules. "Lands first
// time" means that the first handleOps transaction with the userOp succeeds: a
// bundle that runs out of gas costs us money, and the retry hides it.

const VERSIONS: EntryPointVersion[] = ["0.6", "0.7", "0.8", "0.9"]
const CALLS = [{ to: zeroAddress, data: "0x", value: 0n }] as const

type Relay = Awaited<ReturnType<typeof startAltoWithFlags>>
type Client = Awaited<ReturnType<typeof getSmartAccountClient>>

let chain: Awaited<ReturnType<typeof startAmsterdamChain>>

beforeAll(async () => {
    chain = await startAmsterdamChain()
}, 120_000)

afterAll(async () => {
    await chain?.stop()
})

// Runs a relay with these flags for the tests of the enclosing describe.
const useRelay = (flags: Record<string, unknown>) => {
    let relay: Relay | undefined

    const getRelay = () => {
        if (!relay) {
            throw new Error("The relay is not running")
        }
        return relay
    }

    beforeAll(async () => {
        relay = await startAltoWithFlags({ anvilRpc: chain.anvilRpc, flags })
    }, 90_000)

    beforeEach(async () => {
        await beforeEachCleanUp({
            anvilRpc: chain.anvilRpc,
            altoRpc: getRelay().altoRpc
        })
    })

    afterAll(async () => {
        await relay?.stop()
    })

    return getRelay
}

const getDeposit = (entryPoint: Address, account: Address) =>
    getPublicClient(chain.anvilRpc).readContract({
        address: entryPoint,
        abi: entryPoint07Abi,
        functionName: "balanceOf",
        args: [account]
    })

// The gas rules depend on what exists already, so check where a test starts.
const expectUnusedAccount = async ({
    entryPoint,
    address,
    balance
}: {
    entryPoint: Address
    address: Address
    balance: bigint
}) => {
    const publicClient = getPublicClient(chain.anvilRpc)
    expect({
        balance: await publicClient.getBalance({ address }),
        nonce: await publicClient.getTransactionCount({ address }),
        code: await publicClient.getCode({ address }),
        deposit: await getDeposit(entryPoint, address)
    }).toEqual({ balance, nonce: 0, code: undefined, deposit: 0n })
}

// Where to start looking for the bundles of a userOp that is sent next. The
// current block can hold an earlier userOp of the same account.
const getNextBlock = async () =>
    (await getPublicClient(chain.anvilRpc).getBlockNumber()) + 1n

// The receipt of every handleOps transaction with a userOp from this sender,
// in the order they were mined.
const getBundleAttempts = async ({
    entryPoint,
    sender,
    fromBlock
}: {
    entryPoint: Address
    sender: Address
    fromBlock: bigint
}): Promise<TransactionReceipt[]> => {
    const publicClient = getPublicClient(chain.anvilRpc)
    const latestBlock = await publicClient.getBlockNumber()
    const attempts: TransactionReceipt[] = []

    for (let block = fromBlock; block <= latestBlock; block++) {
        const { transactions } = await publicClient.getBlock({
            blockNumber: block,
            includeTransactions: true
        })
        for (const { hash, to, input } of transactions) {
            if (!(to && isAddressEqual(to, entryPoint))) {
                continue
            }
            const { functionName, args } = decodeFunctionData({
                abi: [...entryPoint06Abi, ...entryPoint07Abi],
                data: input
            })
            if (
                functionName === "handleOps" &&
                args[0].some((userOp) => isAddressEqual(userOp.sender, sender))
            ) {
                attempts.push(
                    await publicClient.getTransactionReceipt({ hash })
                )
            }
        }
    }

    return attempts
}

const waitForReceipt = async ({
    relay,
    entryPointVersion,
    client,
    hash
}: {
    relay: Relay
    entryPointVersion: EntryPointVersion
    client: Client
    hash: Hash
}): Promise<UserOperationReceipt> => {
    try {
        return await client.waitForUserOperationReceipt({
            hash,
            timeout: 20_000
        })
    } catch (cause) {
        const { status } = await getPimlicoClient({
            entryPointVersion,
            altoRpc: relay.altoRpc
        }).getUserOperationStatus({ hash })
        // A log entry starts with a time and its message. The fields follow on
        // lines of their own.
        const messages = relay
            .logs()
            .split("\n")
            .filter((line) => line.startsWith("[") && line.includes(hash))
            .join("\n")
        throw new Error(
            `No receipt for userOp ${hash}, its status is ${status}. Relay logs:\n${messages}`,
            { cause }
        )
    }
}

const expectLandsFirstTime = (
    receipt: UserOperationReceipt,
    attempts: TransactionReceipt[]
) => {
    expect(attempts.map(({ status }) => status)).toEqual(["success"])
    expect(receipt.success).toBe(true)
    expect(receipt.receipt.transactionHash).toBe(attempts[0].transactionHash)
}

type PaymasterFields =
    | { paymasterAndData: Hex }
    | {
          paymaster: Address
          paymasterData: Hex
          paymasterVerificationGasLimit: bigint
          paymasterPostOpGasLimit: bigint
      }

const getPaymasterFields = (
    entryPointVersion: EntryPointVersion,
    paymaster: Address
): PaymasterFields =>
    entryPointVersion === "0.6"
        ? { paymasterAndData: paymaster }
        : {
              paymaster,
              paymasterData: "0x",
              paymasterVerificationGasLimit: 100_000n,
              paymasterPostOpGasLimit: 50_000n
          }

// Sends the first userOp of an account that does not exist yet. Its EIP-7702
// authorization turns the account into a smart account.
const send7702FromEmptyAccount = async ({
    relay,
    entryPointVersion,
    fields
}: {
    relay: Relay
    entryPointVersion: EntryPointVersion
    fields: PaymasterFields | { maxFeePerGas: 0n; maxPriorityFeePerGas: 0n }
}) => {
    const entryPoint = getEntryPointAddress(entryPointVersion)
    const privateKey = generatePrivateKey()
    const client = await getSmartAccountClient({
        entryPointVersion,
        anvilRpc: chain.anvilRpc,
        altoRpc: relay.altoRpc,
        privateKey,
        use7702: true,
        fundAccount: false
    })
    const sender = client.account.address
    await expectUnusedAccount({ entryPoint, address: sender, balance: 0n })

    const fromBlock = await getNextBlock()
    const hash = await client.sendUserOperation({
        calls: [...CALLS],
        authorization: await privateKeyToAccount(privateKey).signAuthorization({
            chainId: foundry.id,
            nonce: 0,
            contractAddress:
                getSimple7702AccountImplementationAddress(entryPointVersion)
        }),
        ...fields
    })
    const receipt = await waitForReceipt({
        relay,
        entryPointVersion,
        client,
        hash
    })
    const attempts = await getBundleAttempts({ entryPoint, sender, fromBlock })

    return { receipt, attempts }
}

const BOOSTED = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n } as const

describe("without glamsterdam-enabled", () => {
    const getRelay = useRelay({
        "fixed-gas-limit-for-estimation": "16000000"
    })

    // Control: the bug that glamsterdam-enabled fixes. It proves that the
    // tests below can see a failed first bundle.
    test.each(VERSIONS)(
        "%s: the first bundle of a boosted 7702 userOp from an empty account reverts",
        async (entryPointVersion) => {
            const { receipt, attempts } = await send7702FromEmptyAccount({
                relay: getRelay(),
                entryPointVersion,
                fields: BOOSTED
            })

            expect(attempts.map(({ status }) => status)).toEqual([
                "reverted",
                "success"
            ])
            expect(receipt.success).toBe(true)
        }
    )
})

describe.each([
    ["with glamsterdam-enabled", false],
    ["with glamsterdam-enabled and rpc-gas-estimate", true]
])("%s", (_name, rpcGasEstimate) => {
    const getRelay = useRelay({
        "glamsterdam-enabled": true,
        "rpc-gas-estimate": rpcGasEstimate
    })

    test.each(VERSIONS)(
        "%s: a boosted 7702 userOp from an empty account lands first time",
        async (entryPointVersion) => {
            const { receipt, attempts } = await send7702FromEmptyAccount({
                relay: getRelay(),
                entryPointVersion,
                fields: BOOSTED
            })

            expectLandsFirstTime(receipt, attempts)
        }
    )

    test.each(VERSIONS)(
        "%s: a sponsored 7702 userOp from an empty account pays for its bundle",
        async (entryPointVersion) => {
            const entryPoint = getEntryPointAddress(entryPointVersion)
            const paymaster = await deployFundedPaymaster({
                anvilRpc: chain.anvilRpc,
                entryPoint
            })

            const { receipt, attempts } = await send7702FromEmptyAccount({
                relay: getRelay(),
                entryPointVersion,
                fields: getPaymasterFields(entryPointVersion, paymaster)
            })

            expectLandsFirstTime(receipt, attempts)

            const [{ gasUsed, effectiveGasPrice, logs }] = attempts
            const [event] = parseEventLogs({
                abi: entryPoint07Abi,
                eventName: "UserOperationEvent",
                args: { userOpHash: receipt.userOpHash },
                logs
            })
            expect(event.args.paymaster).toBe(paymaster)
            expect(event.args.actualGasCost).toBeGreaterThan(0n)
            expect(gasUsed * effectiveGasPrice).toBeLessThanOrEqual(
                event.args.actualGasCost
            )
        }
    )
})

// A self-paying userOp gets its unused gas money back in its deposit. When that
// is empty, this costs gas that no limit in the userOp covers. Nothing here adds
// slack that would hide a missing reserve. The 0.6 gas limit has slack of its
// own, so 0.6 only shows that nothing broke.
describe("with glamsterdam-enabled and no slack in the gas limits", () => {
    const getRelay = useRelay({
        "glamsterdam-enabled": true,
        "v6-call-gas-limit-multiplier": "100",
        "v6-verification-gas-limit-multiplier": "100",
        "v6-pre-verification-gas-limit-multiplier": "100",
        "v7-call-gas-limit-multiplier": "100",
        "v7-verification-gas-limit-multiplier": "100",
        "v7-paymaster-verification-gas-limit-multiplier": "100",
        "v7-paymaster-post-op-gas-limit-multiplier": "100",
        "v7-pre-verification-gas-limit-multiplier": "100",
        "executor-gas-multiplier": "100",
        "gas-limit-rounding-multiple": "1",
        "send-handle-ops-retry-count": 1
    })

    const getUndeployedClient = async (
        entryPointVersion: EntryPointVersion
    ) => {
        const client = await getSmartAccountClient({
            entryPointVersion,
            anvilRpc: chain.anvilRpc,
            altoRpc: getRelay().altoRpc
        })
        await expectUnusedAccount({
            entryPoint: getEntryPointAddress(entryPointVersion),
            address: client.account.address,
            balance: parseEther("100")
        })
        return client
    }

    const expectSelfPayingLandsFirstTime = async ({
        entryPointVersion,
        client,
        hash,
        fromBlock
    }: {
        entryPointVersion: EntryPointVersion
        client: Client
        hash: Hash
        fromBlock: bigint
    }) => {
        const entryPoint = getEntryPointAddress(entryPointVersion)
        const sender = client.account.address
        const receipt = await waitForReceipt({
            relay: getRelay(),
            entryPointVersion,
            client,
            hash
        })

        expectLandsFirstTime(
            receipt,
            await getBundleAttempts({ entryPoint, sender, fromBlock })
        )
        expect(await getDeposit(entryPoint, sender)).toBeGreaterThan(0n)

        return receipt.receipt.transactionHash
    }

    test.each(VERSIONS)(
        "%s: a self-paying deployment lands first time",
        async (entryPointVersion) => {
            const client = await getUndeployedClient(entryPointVersion)
            const fromBlock = await getNextBlock()

            const hash = await client.sendUserOperation({ calls: [...CALLS] })

            await expectSelfPayingLandsFirstTime({
                entryPointVersion,
                client,
                hash,
                fromBlock
            })
        }
    )

    test.each(VERSIONS)(
        "%s: two self-paying userOps of existing accounts with empty deposits land first time in one bundle",
        async (entryPointVersion) => {
            // The shared helpers ignore errors
            const debugClient = createClient({
                transport: http(getRelay().altoRpc, { retryCount: 0 }),
                rpcSchema:
                    rpcSchema<
                        [
                            {
                                Method: "debug_bundler_setBundlingMode"
                                Parameters: ["manual"]
                                ReturnType: string
                            },
                            {
                                Method: "debug_bundler_sendBundleNow"
                                Parameters: []
                                ReturnType: string
                            }
                        ]
                    >()
            })
            const clients = [
                await getUndeployedClient(entryPointVersion),
                await getUndeployedClient(entryPointVersion)
            ]
            // Deploy the accounts first. The limits of a deployment leave
            // enough spare gas for a second refund, which would hide a reserve
            // for only one. Boosted, so that the deposits stay empty.
            for (const client of clients) {
                const { success } = await waitForReceipt({
                    relay: getRelay(),
                    entryPointVersion,
                    client,
                    hash: await client.sendUserOperation({
                        calls: [...CALLS],
                        ...BOOSTED
                    })
                })
                expect(success).toBe(true)
                expect(
                    await getDeposit(
                        getEntryPointAddress(entryPointVersion),
                        client.account.address
                    )
                ).toBe(0n)
            }
            const fromBlock = await getNextBlock()

            expect(
                await debugClient.request({
                    method: "debug_bundler_setBundlingMode",
                    params: ["manual"]
                })
            ).toBe("ok")
            const hashes = await Promise.all(
                clients.map((client) =>
                    client.sendUserOperation({ calls: [...CALLS] })
                )
            )
            expect(
                await debugClient.request({
                    method: "debug_bundler_sendBundleNow",
                    params: []
                })
            ).toBe("ok")

            const [first, second] = await Promise.all(
                clients.map((client, index) =>
                    expectSelfPayingLandsFirstTime({
                        entryPointVersion,
                        client,
                        hash: hashes[index],
                        fromBlock
                    })
                )
            )
            expect(second).toBe(first)
        }
    )
})

// Runtime code of a paymaster that accepts every userOp, but only when the
// transaction comes from one of these accounts or from nobody (an eth_call
// without a sender). It returns an empty context, so it has no postOp.
const getAllowlistingPaymasterCode = (allowed: Address[]): Hex => {
    const checks = concat([
        "0x3215", // ORIGIN ISZERO
        // ORIGIN PUSH20 <address> EQ OR
        ...allowed.map((address) => concat(["0x3273", address, "0x1417"]))
    ])
    const accept = (checks.length - 2) / 2 + 6
    return concat([
        checks,
        `0x60${accept.toString(16).padStart(2, "0")}57`, // PUSH1 accept JUMPI
        "0x5f5ffd", // revert(0, 0)
        // accept: return ("", 0)
        "0x5b60405f5260605ff3"
    ])
}

// Not on 0.6: an estimate there runs from the utility wallet, so such a
// paymaster fails before the userOp is accepted.
describe("with rpc-gas-estimate and a paymaster that allowlists executors", () => {
    const getRelay = useRelay({
        "glamsterdam-enabled": true,
        "rpc-gas-estimate": true
    })

    test.each(VERSIONS.filter((version) => version !== "0.6"))(
        "%s: a sponsored 7702 userOp lands first time",
        async (entryPointVersion) => {
            const relay = getRelay()
            const paymaster = privateKeyToAddress(generatePrivateKey())
            await createTestClient({
                chain: foundry,
                mode: "anvil",
                transport: http(chain.anvilRpc)
            }).setCode({
                address: paymaster,
                bytecode: getAllowlistingPaymasterCode(relay.executors)
            })
            await depositTo({
                anvilRpc: chain.anvilRpc,
                entryPoint: getEntryPointAddress(entryPointVersion),
                account: paymaster
            })

            const { receipt, attempts } = await send7702FromEmptyAccount({
                relay,
                entryPointVersion,
                fields: getPaymasterFields(entryPointVersion, paymaster)
            })

            expectLandsFirstTime(receipt, attempts)
        }
    )
})
