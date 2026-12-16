import {
    decodeNonce,
    encodeNonce,
    getRequiredPrefund
} from "permissionless/utils"
import {
    http,
    type Address,
    BaseError,
    type Hex,
    RpcRequestError,
    concat,
    createPublicClient,
    createTestClient,
    encodeFunctionData,
    getAddress,
    getContract,
    parseEther,
    parseGwei,
    slice,
    zeroAddress
} from "viem"
import {
    type EntryPointVersion,
    type UserOperation,
    UserOperationReceiptNotFoundError,
    entryPoint06Address,
    entryPoint07Address,
    entryPoint08Address,
    entryPoint09Address,
    formatUserOperationRequest
} from "viem/account-abstraction"
import {
    generatePrivateKey,
    privateKeyToAccount,
    privateKeyToAddress,
    sign
} from "viem/accounts"
import { foundry } from "viem/chains"
import { beforeEach, describe, expect, inject, test } from "vitest"
import { deployPaymaster } from "../src/testPaymaster.js"
import {
    BASE_EIP7702_PROXY,
    BASE_EIP7702_PROXY_NONCE_TRACKER,
    ERC1967_IMPLEMENTATION_SLOT,
    baseEip7702ProxyAbi,
    baseEip7702ProxyNonceTrackerAbi,
    getSetImplementationHash,
    getSimple7702AccountValidatorAddress
} from "../src/utils/baseEip7702Proxy.js"
import { getEntryPointAbi } from "../src/utils/entrypoint.js"
import {
    beforeEachCleanUp,
    getSimple7702AccountImplementationAddress,
    getSmartAccountClient,
    sendBundleNow,
    setBundlingMode
} from "../src/utils/index.js"

describe.each([
    {
        entryPoint: entryPoint06Address,
        entryPointVersion: "0.6" as EntryPointVersion
    },
    {
        entryPoint: entryPoint07Address,
        entryPointVersion: "0.7" as EntryPointVersion
    },
    {
        entryPoint: entryPoint08Address,
        entryPointVersion: "0.8" as EntryPointVersion
    },
    {
        entryPoint: entryPoint09Address,
        entryPointVersion: "0.9" as EntryPointVersion
    }
])(
    "$entryPointVersion supports eth_sendUserOperation",
    ({ entryPoint, entryPointVersion }) => {
        const TO_ADDRESS = "0x23B608675a2B2fB1890d3ABBd85c5775c51691d5"
        const VALUE = parseEther("0.15")
        let paymaster: Address

        const anvilRpc = inject("anvilRpc")
        const altoRpc = inject("altoRpc")

        const anvilClient = createTestClient({
            chain: foundry,
            mode: "anvil",
            transport: http(anvilRpc)
        })

        const publicClient = createPublicClient({
            transport: http(anvilRpc),
            chain: foundry
        })

        beforeEach(async () => {
            await beforeEachCleanUp({ anvilRpc, altoRpc })
            paymaster = await deployPaymaster({
                entryPoint,
                anvilRpc
            })
        })

        test("Should throw if EntryPoint is not supported", async () => {
            const smartAccountClient = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const fakeEntryPoint = privateKeyToAddress(generatePrivateKey())

            await expect(async () =>
                smartAccountClient.estimateUserOperationGas({
                    calls: [
                        {
                            to: "0x23B608675a2B2fB1890d3ABBd85c5775c51691d5",
                            data: "0x",
                            value: 0n
                        }
                    ],
                    entryPointAddress: fakeEntryPoint
                })
            ).rejects.toThrow(/EntryPoint .* not supported/)
        })

        test("Send UserOperation", async () => {
            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const hash = await client.sendUserOperation({
                calls: [
                    {
                        to: TO_ADDRESS,
                        value: VALUE,
                        data: "0x"
                    }
                ]
            })

            await new Promise((resolve) => setTimeout(resolve, 1500))

            await client.waitForUserOperationReceipt({ hash })

            expect(
                await publicClient.getBalance({ address: TO_ADDRESS })
            ).toBeGreaterThanOrEqual(VALUE)
        })

        test("Replace mempool transaction", async () => {
            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            await anvilClient.setAutomine(false)
            await anvilClient.mine({ blocks: 1 })

            const hash = await client.sendUserOperation({
                calls: [
                    {
                        to: TO_ADDRESS,
                        value: VALUE,
                        data: "0x"
                    }
                ]
            })

            await new Promise((resolve) => setTimeout(resolve, 1500))

            // increase next block base fee whilst current tx is in mempool
            await anvilClient.setNextBlockBaseFeePerGas({
                baseFeePerGas: parseGwei("150")
            })
            await new Promise((resolve) => setTimeout(resolve, 2500))

            // check that no tx was mined
            await expect(async () => {
                await client.getUserOperationReceipt({
                    hash
                })
            }).rejects.toThrow(UserOperationReceiptNotFoundError)

            // new block should trigger alto's mempool to replace the eoa tx with too low gasPrice
            await anvilClient.mine({ blocks: 1 })
            await new Promise((resolve) => setTimeout(resolve, 5000))
            await anvilClient.mine({ blocks: 1 })

            const opReceipt = await client.getUserOperationReceipt({
                hash
            })

            expect(opReceipt?.success).equal(true)
            expect(
                await publicClient.getBalance({ address: TO_ADDRESS })
            ).toBeGreaterThanOrEqual(VALUE)
        })

        test("Send multiple UserOperations", async () => {
            const firstClient = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })
            const secondClient = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            await setBundlingMode({
                mode: "manual",
                altoRpc
            })

            const firstHash = await firstClient.sendUserOperation({
                calls: [
                    {
                        to: TO_ADDRESS,
                        value: VALUE,
                        data: "0x"
                    }
                ]
            })
            const secondHash = await secondClient.sendUserOperation({
                calls: [
                    {
                        to: TO_ADDRESS,
                        value: VALUE,
                        data: "0x"
                    }
                ]
            })

            await expect(() =>
                firstClient.getUserOperationReceipt({
                    hash: firstHash
                })
            ).rejects.toThrow(UserOperationReceiptNotFoundError)
            await expect(() =>
                secondClient.getUserOperationReceipt({
                    hash: secondHash
                })
            ).rejects.toThrow(UserOperationReceiptNotFoundError)

            await sendBundleNow({ altoRpc })

            expect(
                (
                    await firstClient.waitForUserOperationReceipt({
                        hash: firstHash
                    })
                ).success
            ).toEqual(true)
            expect(
                (
                    await secondClient.waitForUserOperationReceipt({
                        hash: secondHash
                    })
                ).success
            ).toEqual(true)

            expect(
                await publicClient.getBalance({ address: TO_ADDRESS })
            ).toBeGreaterThanOrEqual(VALUE * 2n)
        })

        test("Send parallel UserOperations", async () => {
            const nonceKeys = [10n, 12n, 4n, 1n]

            await setBundlingMode({
                mode: "manual",
                altoRpc
            })

            const privateKey = generatePrivateKey()

            const entryPointContract = getContract({
                address: entryPoint,
                abi: getEntryPointAbi(entryPointVersion),
                client: {
                    public: publicClient
                }
            })

            // Needs to deploy user op first
            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc,
                privateKey
            })

            const deploymentHash = await client.sendUserOperation({
                calls: [
                    {
                        to: client.account.address,
                        value: parseEther("0.01"),
                        data: "0x"
                    }
                ]
            })

            await sendBundleNow({ altoRpc })

            // Submission does not imply inclusion. Preparing the next operations
            // too early can attach stale factory data and fail with AA10.
            const deploymentReceipt = await client.waitForUserOperationReceipt({
                hash: deploymentHash
            })
            expect(deploymentReceipt.success).toBe(true)
            expect(await client.account.isDeployed()).toBe(true)

            const opHashes = await Promise.all(
                nonceKeys.map((nonceKey) =>
                    client.sendUserOperation({
                        calls: [
                            {
                                to: TO_ADDRESS,
                                value: VALUE,
                                data: "0x"
                            }
                        ],
                        nonce: encodeNonce({
                            key: nonceKey,
                            sequence: 0n
                        })
                    })
                )
            )

            await sendBundleNow({ altoRpc })

            const receipts = await Promise.all(
                opHashes.map(async (hash) => {
                    const receipt = await client.waitForUserOperationReceipt({
                        hash
                    })

                    return receipt
                })
            )

            expect(receipts.every((receipt) => receipt.success)).toEqual(true)

            expect(
                receipts.every(
                    (receipt) =>
                        receipt.receipt.transactionHash ===
                        receipts[0].receipt.transactionHash
                )
            ).toEqual(true)

            // user ops whould be ordered by the nonce key
            const logs = await entryPointContract.getEvents.UserOperationEvent()

            // @ts-ignore
            const bundleNonceKeys = logs.map(
                (log) => decodeNonce(log.args.nonce as bigint).key
            )

            const sortedNonceKeys = [...nonceKeys].sort(
                (a, b) => Number(a) - Number(b)
            )

            expect(new Set(bundleNonceKeys)).toEqual(new Set(sortedNonceKeys))
        })

        test("Send queued UserOperations", async () => {
            // Doesn't work with v0.6 userops
            if (entryPointVersion === "0.6") {
                return
            }

            await setBundlingMode({
                mode: "manual",
                altoRpc
            })

            const entryPointContract = getContract({
                address: entryPoint,
                abi: getEntryPointAbi(entryPointVersion),
                client: {
                    public: publicClient
                }
            })

            const privateKey = generatePrivateKey()

            // Needs to deploy user op first
            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc,
                privateKey
            })

            const deploymentHash = await client.sendUserOperation({
                calls: [
                    {
                        to: client.account.address,
                        value: parseEther("0.01"),
                        data: "0x"
                    }
                ]
            })

            await sendBundleNow({ altoRpc })

            const deploymentReceipt = await client.waitForUserOperationReceipt({
                hash: deploymentHash
            })
            expect(deploymentReceipt.success).toBe(true)
            expect(await client.account.isDeployed()).toBe(true)

            const nonceKey = 100n
            const nonceValueDiffs = [0n, 1n, 2n]

            // Send 3 sequential user ops
            const sendUserOperation = (nonce: bigint) => {
                return client.sendUserOperation({
                    calls: [
                        {
                            to: TO_ADDRESS,
                            value: VALUE,
                            data: "0x"
                        }
                    ],
                    nonce: nonce
                })
            }
            const opHashes: Hex[] = []
            const nonce = (await entryPointContract.read.getNonce([
                client.account.address,
                nonceKey
            ])) as bigint

            for (const nonceValueDiff of nonceValueDiffs) {
                opHashes.push(await sendUserOperation(nonce + nonceValueDiff))
            }

            await sendBundleNow({ altoRpc })

            const receipts = await Promise.all(
                opHashes.map(async (hash) => {
                    const receipt = await client.waitForUserOperationReceipt({
                        hash
                    })

                    return receipt
                })
            )

            expect(receipts.every((receipt) => receipt.success)).toEqual(true)

            expect(
                receipts.every(
                    (receipt) =>
                        receipt.receipt.transactionHash ===
                        receipts[0].receipt.transactionHash
                )
            ).toEqual(true)
        })

        test("Should throw 'already known' if same userOperation is sent twice", async () => {
            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const op = (await client.prepareUserOperation({
                calls: [
                    {
                        to: TO_ADDRESS,
                        value: VALUE,
                        data: "0x"
                    }
                ]
            })) as UserOperation
            op.signature = await client.account.signUserOperation(op)

            await client.sendUserOperation(op) // first should go through

            await expect(async () => {
                await client.sendUserOperation(op) // second should fail due to "already known"
            }).rejects.toThrowError(
                expect.objectContaining({
                    details: expect.stringContaining("Already known")
                })
            )
        })

        test("Should throw AA24 if signature is invalid", async () => {
            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const op = (await client.prepareUserOperation({
                calls: [
                    {
                        to: TO_ADDRESS,
                        value: VALUE,
                        data: "0x"
                    }
                ],
                signatures: await client.account.getStubSignature() // FAILING CONDITION
            })) as UserOperation

            await expect(async () => {
                await client.sendUserOperation(op)
            }).rejects.toThrowError(
                expect.objectContaining({
                    name: "UserOperationExecutionError",
                    details: expect.stringMatching(
                        /(AA24|Invalid UserOperation signature or paymaster signature)/i
                    )
                })
            )
        })

        test("Should throw AA34 if paymaster signature is invalid", async () => {
            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const op = (await client.prepareUserOperation({
                calls: [
                    {
                        to: TO_ADDRESS,
                        value: VALUE,
                        data: "0x"
                    }
                ]
            })) as UserOperation

            const invalidPaymasterSignature = "0xff"

            if (entryPointVersion === "0.6") {
                op.paymasterAndData = concat([
                    paymaster,
                    invalidPaymasterSignature
                ])
            } else {
                op.paymaster = paymaster
                op.paymasterData = invalidPaymasterSignature // FAILING CONDITION
                op.paymasterVerificationGasLimit = 100_000n
            }

            op.signature = await client.account.signUserOperation(op)

            await expect(async () => {
                await client.sendUserOperation(op)
            }).rejects.toThrowError(
                expect.objectContaining({
                    name: "UserOperationExecutionError",
                    details: expect.stringMatching(
                        /(AA34|Invalid UserOperation signature or paymaster signature)/i
                    )
                })
            )
        })

        test("Should reject userOperation with insufficient prefund", async () => {
            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const op = (await client.prepareUserOperation({
                calls: [
                    {
                        to: TO_ADDRESS,
                        value: 0n,
                        data: "0x"
                    }
                ]
            })) as UserOperation

            op.signature = await client.account.signUserOperation(op)

            const requiedPrefund = getRequiredPrefund({
                userOperation: op,
                entryPointVersion: entryPointVersion
            })

            // Should throw when there is insufficient prefund
            await anvilClient.setBalance({
                address: client.account.address,
                value: requiedPrefund - 1n
            })

            await expect(async () => {
                await client.sendUserOperation(op)
            }).rejects.toThrowError(
                expect.objectContaining({
                    name: "UserOperationExecutionError",
                    details: expect.stringMatching(/(AA21|didn't pay prefund)/i)
                })
            )

            // Should be able to send userOperation when there is sufficient prefund
            await anvilClient.setBalance({
                address: client.account.address,
                value: requiedPrefund
            })

            const hash = await client.sendUserOperation(op)

            await new Promise((resolve) => setTimeout(resolve, 1500))

            const receipt = await client.waitForUserOperationReceipt({ hash })
            expect(receipt.success).toEqual(true)
        })

        test("Should send userOp with 7702Auth", async () => {
            const privateKey = generatePrivateKey()
            const smartAccountClient = await getSmartAccountClient({
                entryPointVersion,
                privateKey,
                anvilRpc,
                altoRpc,
                use7702: true
            })

            const owner = privateKeyToAccount(privateKey)

            const authorization = await owner.signAuthorization({
                chainId: foundry.id,
                nonce: await publicClient.getTransactionCount({
                    address: owner.address
                }),
                contractAddress:
                    getSimple7702AccountImplementationAddress(entryPointVersion)
            })

            const hash = await smartAccountClient.sendUserOperation({
                calls: [
                    {
                        to: zeroAddress,
                        data: "0x",
                        value: 0n
                    }
                ],
                authorization
            })

            await new Promise((resolve) => setTimeout(resolve, 1500))

            const receipt =
                await smartAccountClient.waitForUserOperationReceipt({ hash })

            expect(receipt.success).toBe(true)
        })

        test("Should AA25 throw when sending userOp with nonce + 1", async () => {
            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const entryPointContract = getContract({
                address: entryPoint,
                abi: getEntryPointAbi(entryPointVersion),
                client: {
                    public: publicClient
                }
            })

            // Get current nonce
            const currentNonce = (await entryPointContract.read.getNonce([
                client.account.address,
                0n // nonce key
            ])) as bigint

            // Try to send with nonce + 1 (should fail)
            await expect(async () => {
                await client.sendUserOperation({
                    calls: [
                        {
                            to: TO_ADDRESS,
                            value: VALUE,
                            data: "0x"
                        }
                    ],
                    nonce: currentNonce + 1n
                })
            }).rejects.toThrowError(
                expect.objectContaining({
                    name: "UserOperationExecutionError",
                    details: expect.stringMatching(
                        /(AA25|Invalid account nonce)/i
                    )
                })
            )
        })

        // Upgrades a fresh EOA to a smart account through the
        // BaseEIP7702Proxy (https://github.com/base/eip-7702-proxy) in a
        // single userOperation:
        //
        //   1. The EOA signs a 7702 authorization delegating to the
        //      BaseEIP7702Proxy.
        //   2. The userOp carries the SHORT-form factory "0x7702" plus
        //      factoryData = setImplementation(...): the EntryPoint executes
        //      the factoryData on the sender itself during the creation
        //      phase, which sets the ERC-1967 implementation slot to
        //      Simple7702Account before validateUserOp runs.
        //
        // The short form only works if the bundler pads the factory to the
        // full 20-byte 0x7702 marker when packing initCode; otherwise the
        // EntryPoint's Eip7702Support marker check fails and simulation
        // reverts (AA10 "sender already constructed" on v0.8).
        test("Should send userOp with short-form 0x7702 factory and factoryData", async (ctx) => {
            // Requires Eip7702Support (initCode executed on the sender
            // during the creation phase), introduced in EntryPoint 0.8.
            if (entryPointVersion === "0.6" || entryPointVersion === "0.7") {
                ctx.skip()
            }

            const validator =
                getSimple7702AccountValidatorAddress(entryPointVersion)
            const implementation = getSimple7702AccountImplementationAddress(
                entryPointVersion
            ) as Address

            const privateKey = generatePrivateKey()
            const owner = privateKeyToAccount(privateKey)

            const client = await getSmartAccountClient({
                entryPointVersion,
                privateKey,
                anvilRpc,
                altoRpc,
                use7702: true
            })

            // Signature 1: the EIP-7702 authorization, delegating the EOA to
            // the proxy (not directly to the Simple7702Account
            // implementation).
            const authorization = await owner.signAuthorization({
                chainId: foundry.id,
                nonce: await publicClient.getTransactionCount({
                    address: owner.address
                }),
                contractAddress: BASE_EIP7702_PROXY
            })

            // Signature 2: the proxy's setImplementation payload, a bare
            // ECDSA signature by the EOA key over the proxy's typehash.
            const trackerNonce = await publicClient.readContract({
                address: BASE_EIP7702_PROXY_NONCE_TRACKER,
                abi: baseEip7702ProxyNonceTrackerAbi,
                functionName: "nonces",
                args: [owner.address]
            })
            // Simple7702Account has nothing to initialize.
            const initializeCallData: Hex = "0x"
            const expiry = (await publicClient.getBlock()).timestamp + 3600n

            const setImplementationSignature = await sign({
                hash: getSetImplementationHash({
                    chainId: foundry.id,
                    nonce: trackerNonce,
                    currentImplementation: zeroAddress,
                    newImplementation: implementation,
                    callData: initializeCallData,
                    validator,
                    expiry
                }),
                privateKey,
                to: "hex"
            })

            const factoryData = encodeFunctionData({
                abi: baseEip7702ProxyAbi,
                functionName: "setImplementation",
                args: [
                    implementation,
                    initializeCallData,
                    validator,
                    expiry,
                    setImplementationSignature,
                    false
                ]
            })

            // Signature 3: the userOp itself (Simple7702Account validates
            // ECDSA against address(this), so the EOA key signs it). The
            // SHORT form of the factory marker is the point of this test.
            const hash = await client.sendUserOperation({
                calls: [
                    {
                        to: zeroAddress,
                        data: "0x",
                        value: 0n
                    }
                ],
                factory: "0x7702",
                factoryData,
                authorization
            })

            const receipt = await client.waitForUserOperationReceipt({ hash })
            expect(receipt.success).toEqual(true)

            // The EOA's code must be the 7702 delegation designator to the
            // proxy.
            const code = await publicClient.getCode({ address: owner.address })
            expect(code?.toLowerCase()).toEqual(
                concat(["0xef0100", BASE_EIP7702_PROXY]).toLowerCase()
            )

            // The ERC-1967 implementation slot must hold Simple7702Account.
            const rawImplementation = await publicClient.getStorageAt({
                address: owner.address,
                slot: ERC1967_IMPLEMENTATION_SLOT
            })
            expect(rawImplementation).toBeDefined()
            expect(getAddress(slice(rawImplementation as Hex, 12))).toEqual(
                implementation
            )

            // setImplementation consumed the EOA's NonceTracker nonce.
            expect(
                await publicClient.readContract({
                    address: BASE_EIP7702_PROXY_NONCE_TRACKER,
                    abi: baseEip7702ProxyNonceTrackerAbi,
                    functionName: "nonces",
                    args: [owner.address]
                })
            ).toEqual(trackerNonce + 1n)
        })

        // Skip for v0.6 - doesn't have factory field. test.each gets no test
        // context in this vitest version, hence skipIf.
        test.skipIf(entryPointVersion === "0.6").each([
            {
                testName: "short form (0x7702)",
                factory: "0x7702" as Hex
            },
            {
                testName:
                    "zero-padded form (0x7702000000000000000000000000000000000000)",
                factory: "0x7702000000000000000000000000000000000000" as Hex
            }
        ])(
            "Should reject userOp with factory $testName but no eip7702Auth",
            async ({ factory }) => {
                const client = await getSmartAccountClient({
                    entryPointVersion,
                    anvilRpc,
                    altoRpc
                })

                const op = (await client.prepareUserOperation({
                    calls: [
                        {
                            to: TO_ADDRESS,
                            value: VALUE,
                            data: "0x"
                        }
                    ]
                })) as UserOperation

                // Set factory to 0x7702 without providing eip7702Auth
                op.factory = factory
                op.factoryData = undefined

                op.signature = await client.account.signUserOperation(op)

                try {
                    await client.sendUserOperation(op)
                    expect.fail("Must throw")
                } catch (err) {
                    expect(err).toBeInstanceOf(BaseError)
                    const error = err as BaseError

                    expect(error.details).toMatch(
                        /factory is 0x7702 but eip7702Auth is not provided/i
                    )

                    const rpcError = error.walk(
                        (e) => e instanceof RpcRequestError
                    ) as RpcRequestError
                    expect(rpcError).toBeDefined()
                    expect(rpcError.code).toBe(-32602) // ValidationErrors.InvalidFields
                }
            }
        )

        test.each([
            {
                testName: "r is zero",
                field: "r" as const,
                value: "0x0" as Hex
            },
            {
                testName: "s is zero",
                field: "s" as const,
                value: "0x0" as Hex
            },
            {
                testName: "r exceeds secp256k1 curve order",
                field: "r" as const,
                value: "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff" as Hex
            },
            {
                testName: "s exceeds secp256k1 curve order",
                field: "s" as const,
                value: "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff" as Hex
            },
            {
                testName: "r equals secp256k1 curve order (boundary)",
                field: "r" as const,
                value: "0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141" as Hex
            }
        ])(
            "Should reject 7702Auth with invalid ECDSA signature: $testName",
            async ({ field, value }) => {
                const privateKey = generatePrivateKey()
                const client = await getSmartAccountClient({
                    entryPointVersion,
                    privateKey,
                    anvilRpc,
                    altoRpc,
                    use7702: true
                })

                const owner = privateKeyToAccount(privateKey)

                const authorization = await owner.signAuthorization({
                    chainId: foundry.id,
                    nonce: await publicClient.getTransactionCount({
                        address: owner.address
                    }),
                    contractAddress:
                        getSimple7702AccountImplementationAddress(
                            entryPointVersion
                        )
                })

                // Prepare with valid authorization first, then invalidate
                const op = (await client.prepareUserOperation({
                    calls: [
                        {
                            to: zeroAddress,
                            data: "0x",
                            value: 0n
                        }
                    ],
                    authorization
                })) as UserOperation

                if (op.authorization) {
                    op.authorization[field] = value
                }

                op.signature = await client.account.signUserOperation(op)

                try {
                    await client.sendUserOperation(op)
                    expect.fail("Must throw")
                } catch (err) {
                    expect(err).toBeInstanceOf(BaseError)
                    const error = err as BaseError

                    expect(error.name).toBe("UserOperationExecutionError")
                    expect(error.details).toMatch(/Invalid ECDSA signature/)

                    const rpcError = error.walk(
                        (e) => e instanceof RpcRequestError
                    ) as RpcRequestError
                    expect(rpcError).toBeDefined()
                    expect(rpcError.code).toBe(-32602) // ValidationErrors.InvalidFields
                }
            }
        )

        // The RPC schema accepts an empty hex ("0x") for r and s. It must get
        // the same range-check error as zero, not an internal error.
        test.each([
            { testName: "r is empty", field: "r" as const },
            { testName: "s is empty", field: "s" as const }
        ])(
            "Should reject 7702Auth with an empty ECDSA signature component: $testName",
            async ({ field }) => {
                const privateKey = generatePrivateKey()
                const client = await getSmartAccountClient({
                    entryPointVersion,
                    privateKey,
                    anvilRpc,
                    altoRpc,
                    use7702: true
                })

                const owner = privateKeyToAccount(privateKey)

                const authorization = await owner.signAuthorization({
                    chainId: foundry.id,
                    nonce: await publicClient.getTransactionCount({
                        address: owner.address
                    }),
                    contractAddress:
                        getSimple7702AccountImplementationAddress(
                            entryPointVersion
                        )
                })

                const op = (await client.prepareUserOperation({
                    calls: [
                        {
                            to: zeroAddress,
                            data: "0x",
                            value: 0n
                        }
                    ],
                    authorization
                })) as UserOperation

                op.signature = await client.account.signUserOperation(op)

                // viem's request formatter calls BigInt on r and s, which
                // throws on "0x", so empty the field after formatting and
                // send the raw request.
                const request = formatUserOperationRequest(op)
                if (request.eip7702Auth) {
                    request.eip7702Auth[field] = "0x"
                }

                try {
                    await client.request({
                        method: "eth_sendUserOperation",
                        params: [request, entryPoint]
                    })
                    expect.fail("Must throw")
                } catch (err) {
                    expect(err).toBeInstanceOf(BaseError)
                    const error = err as BaseError

                    expect(error.details).toBe(
                        "Invalid EIP-7702 authorization: Invalid ECDSA signature (r and s must be in [1, secp256k1.n))"
                    )

                    const rpcError = error.walk(
                        (e) => e instanceof RpcRequestError
                    ) as RpcRequestError
                    expect(rpcError).toBeInstanceOf(RpcRequestError)
                    expect(rpcError.code).toBe(-32602) // ValidationErrors.InvalidFields
                }
            }
        )

        test("Should estimate userOp with 7702Auth whose stub signature is out of range", async () => {
            const privateKey = generatePrivateKey()
            const client = await getSmartAccountClient({
                entryPointVersion,
                privateKey,
                anvilRpc,
                altoRpc,
                use7702: true
            })

            const owner = privateKeyToAccount(privateKey)

            const authorization = await owner.signAuthorization({
                chainId: foundry.id,
                nonce: await publicClient.getTransactionCount({
                    address: owner.address
                }),
                contractAddress:
                    getSimple7702AccountImplementationAddress(entryPointVersion)
            })

            // Estimation skips the ECDSA range check, because clients
            // estimate with stub authorizations that carry dummy r and s.
            const gasEstimate = await client.estimateUserOperationGas({
                calls: [
                    {
                        to: zeroAddress,
                        data: "0x",
                        value: 0n
                    }
                ],
                authorization: {
                    ...authorization,
                    r: "0x0",
                    s: "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
                }
            })

            expect(gasEstimate.callGasLimit).toBeGreaterThan(0n)
            expect(gasEstimate.verificationGasLimit).toBeGreaterThan(0n)
        })

        test("Should reject 7702Auth with high-S (malleated) signature", async () => {
            // secp256k1 group order.
            const SECP256K1_N =
                0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

            const privateKey = generatePrivateKey()
            const client = await getSmartAccountClient({
                entryPointVersion,
                privateKey,
                anvilRpc,
                altoRpc,
                use7702: true
            })

            const owner = privateKeyToAccount(privateKey)

            const authorization = await owner.signAuthorization({
                chainId: foundry.id,
                nonce: await publicClient.getTransactionCount({
                    address: owner.address
                }),
                contractAddress:
                    getSimple7702AccountImplementationAddress(entryPointVersion)
            })

            const op = (await client.prepareUserOperation({
                calls: [
                    {
                        to: zeroAddress,
                        data: "0x",
                        value: 0n
                    }
                ],
                authorization
            })) as UserOperation

            const auth = op.authorization
            if (!auth) {
                throw new Error("prepared userOp is missing its authorization")
            }

            // viem always produces a canonical low-S signature.
            expect(BigInt(auth.s)).toBeLessThanOrEqual(SECP256K1_N / 2n)

            // Malleate into the high-S twin (r, n-s, yParity^1). ECDSA
            // malleability means this recovers the same authority, so the
            // recovered-signer check still passes, but s > n/2 violates EIP-2.
            const originalS = BigInt(auth.s)
            auth.s = `0x${(SECP256K1_N - originalS)
                .toString(16)
                .padStart(64, "0")}` as Hex
            auth.yParity = (auth.yParity ?? 0) ^ 1

            expect(BigInt(auth.s)).toBeGreaterThan(SECP256K1_N / 2n)

            op.signature = await client.account.signUserOperation(op)

            try {
                await client.sendUserOperation(op)
                expect.fail("Must reject high-S EIP-7702 authorization")
            } catch (err) {
                expect(err).toBeInstanceOf(BaseError)
                const error = err as BaseError

                expect(error.name).toBe("UserOperationExecutionError")
                expect(error.details).toMatch(/s must be <= secp256k1\.n\/2/i)

                const rpcError = error.walk(
                    (e) => e instanceof RpcRequestError
                ) as RpcRequestError
                expect(rpcError).toBeDefined()
                expect(rpcError.code).toBe(-32602) // ValidationErrors.InvalidFields
            }
        })

        test("Should accept 7702Auth with low-S signature", async () => {
            // secp256k1 group order.
            const SECP256K1_N =
                0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

            const privateKey = generatePrivateKey()
            const client = await getSmartAccountClient({
                entryPointVersion,
                privateKey,
                anvilRpc,
                altoRpc,
                use7702: true
            })

            const owner = privateKeyToAccount(privateKey)

            const authorization = await owner.signAuthorization({
                chainId: foundry.id,
                nonce: await publicClient.getTransactionCount({
                    address: owner.address
                }),
                contractAddress:
                    getSimple7702AccountImplementationAddress(entryPointVersion)
            })

            // viem produces a canonical low-S signature (s <= secp256k1n/2),
            // which is the valid case that must be accepted end-to-end.
            expect(BigInt(authorization.s)).toBeLessThanOrEqual(
                SECP256K1_N / 2n
            )

            const hash = await client.sendUserOperation({
                calls: [
                    {
                        to: zeroAddress,
                        data: "0x",
                        value: 0n
                    }
                ],
                authorization
            })

            const receipt = await client.waitForUserOperationReceipt({ hash })

            expect(receipt.success).toBe(true)
        })

        test.each([
            {
                sponsored: false,
                testName: "Should bundle 10 userOps sent sequentially"
            },
            {
                sponsored: true,
                testName: "Should bundle 10 sponsored userOps sent sequentially"
            }
        ])("$testName", async ({ sponsored }) => {
            // Skip for v0.6 - doesn't support queued userOps
            if (entryPointVersion === "0.6") {
                return
            }

            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            // Deploy the account and wait for confirmation
            const deployHash = await client.sendUserOperation({
                calls: [
                    {
                        to: client.account.address,
                        value: 0n,
                        data: "0x"
                    }
                ]
            })
            await client.waitForUserOperationReceipt({ hash: deployHash })

            // Now switch to manual bundling for the test
            await setBundlingMode({
                mode: "manual",
                altoRpc
            })

            const entryPointContract = getContract({
                address: entryPoint,
                abi: getEntryPointAbi(entryPointVersion),
                client: {
                    public: publicClient
                }
            })

            // Get starting nonce after deployment
            const startNonce = (await entryPointContract.read.getNonce([
                client.account.address,
                0n // nonce key
            ])) as bigint

            const userOpHashes: Hex[] = []
            const numOps = 10

            // Send 10 userOps with incremental nonces (with or without paymaster)
            for (let i = 0; i < numOps; i++) {
                const userOpHash = await client.sendUserOperation({
                    calls: [
                        {
                            to: TO_ADDRESS,
                            value: parseEther("0.001"),
                            data: "0x"
                        }
                    ],
                    nonce: startNonce + BigInt(i),
                    ...(sponsored
                        ? {
                              paymaster: paymaster,
                              paymasterVerificationGasLimit: 100_000n,
                              paymasterPostOpGasLimit: 50_000n
                          }
                        : {})
                })
                userOpHashes.push(userOpHash)
            }

            // Bundle them all
            await sendBundleNow({ altoRpc })

            // Verify all receipts are successful
            const receipts = await Promise.all(
                userOpHashes.map(async (hash) => {
                    const receipt = await client.waitForUserOperationReceipt({
                        hash
                    })
                    return receipt
                })
            )

            // Verify all ops were included
            expect(receipts.every((receipt) => receipt.success)).toEqual(true)

            // Verify final nonce is correct
            const finalNonce = (await entryPointContract.read.getNonce([
                client.account.address,
                0n
            ])) as bigint
            expect(finalNonce).toEqual(startNonce + BigInt(numOps))

            // If sponsored, verify paymaster was used.
            if (sponsored) {
                expect(
                    receipts.every((receipt) => receipt.paymaster === paymaster)
                ).toEqual(true)
            }
        })

        test("Should throw if paymasterData contains PAYMASTER_SIG_MAGIC (EntryPoint 0.9 only)", async () => {
            // This validation only applies to EntryPoint 0.9
            if (entryPointVersion !== "0.9") {
                return
            }

            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const op = (await client.prepareUserOperation({
                calls: [
                    {
                        to: TO_ADDRESS,
                        value: VALUE,
                        data: "0x"
                    }
                ]
            })) as UserOperation

            // Set paymaster with paymasterData ending in PAYMASTER_SIG_MAGIC
            // This magic value (0x22e325a297439656) indicates the signature should be in paymasterSignature field
            // See: https://docs.erc4337.io/paymasters/paymaster-signature.html
            const paymasterSigMagic = "0x22e325a297439656"
            op.paymaster = paymaster
            op.paymasterVerificationGasLimit = 100_000n
            op.paymasterPostOpGasLimit = 50_000n
            // Append PAYMASTER_SIG_MAGIC to valid paymaster data - this should be rejected
            // (our test paymaster takes no encoded paymasterData, so any
            // bytes stand in for upstream's encodePaymasterData())
            op.paymasterData = concat(["0xdeadbeef", paymasterSigMagic as Hex])

            op.signature = await client.account.signUserOperation(op)

            try {
                await client.sendUserOperation(op)
                expect.fail("Must throw")
            } catch (err) {
                expect(err).toBeInstanceOf(BaseError)
                const error = err as BaseError

                // Check that the error mentions PAYMASTER_SIG_MAGIC
                expect(error.details).toMatch(/PAYMASTER_SIG_MAGIC/i)
                expect(error.details).toBe(
                    "paymasterData incorrectly contains PAYMASTER_SIG_MAGIC signature placeholder. The actual paymaster signature must be included in userOp.paymasterSignature instead."
                )

                // Check for RPC error code
                const rpcError = error.walk(
                    (e) => e instanceof RpcRequestError
                ) as RpcRequestError
                expect(rpcError).toBeDefined()
                expect(rpcError.code).toBe(-32602) // ValidationErrors.InvalidFields
            }
        })

        // A paymaster signs after the user, so its signature travels in
        // paymasterSignature, outside the userOp hash.
        test("Should estimate and include a userOp with a paymasterSignature (EntryPoint 0.9 only)", async (ctx) => {
            if (entryPointVersion !== "0.9") {
                ctx.skip()
            }

            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const paymasterSignature: Hex = `0x${"ab".repeat(65)}`

            // No paymaster gas limits, so viem estimates them through
            // eth_estimateUserOperationGas with the paymasterSignature set.
            const op = (await client.prepareUserOperation({
                calls: [
                    {
                        to: TO_ADDRESS,
                        value: VALUE,
                        data: "0x"
                    }
                ],
                paymaster,
                paymasterData: "0xdeadbeef",
                paymasterSignature
            } as Parameters<
                typeof client.prepareUserOperation
            >[0])) as UserOperation<"0.9">

            expect(op.paymasterSignature).toBe(paymasterSignature)
            expect(op.paymasterVerificationGasLimit).toBeGreaterThan(0n)

            op.signature = await client.account.signUserOperation(op)

            const hash = await client.sendUserOperation(op)
            const receipt = await client.waitForUserOperationReceipt({ hash })

            expect(receipt.success).toBe(true)
            expect(receipt.paymaster).toBe(paymaster)
        })

        // Paymasters return stub data with the signature suffix already packed
        // into paymasterData (data || dummy signature || uint16(length) ||
        // magic); estimation must accept it although sending rejects it.
        test("Should estimate a userOp whose stub paymasterData carries the signature suffix (EntryPoint 0.9 only)", async (ctx) => {
            if (entryPointVersion !== "0.9") {
                ctx.skip()
            }

            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const estimation = await client.estimateUserOperationGas({
                calls: [
                    {
                        to: TO_ADDRESS,
                        value: VALUE,
                        data: "0x"
                    }
                ],
                paymaster,
                paymasterData: concat([
                    "0xdeadbeef",
                    `0x${"ff".repeat(65)}`,
                    "0x0041",
                    "0x22e325a297439656"
                ])
            })

            expect(estimation.verificationGasLimit).toBeGreaterThan(0n)
            expect(estimation.callGasLimit).toBeGreaterThan(0n)
            expect(estimation.preVerificationGas).toBeGreaterThan(0n)
            expect(estimation.paymasterVerificationGasLimit).toBeGreaterThan(0n)
        })

        // Spec D14: viem packs paymasterSignature for any EntryPoint, but
        // before 0.9 the EntryPoint hashes it as paymasterData, so the hashes
        // would disagree.
        test("Should reject paymasterSignature during estimation before EntryPoint 0.9", async (ctx) => {
            if (entryPointVersion !== "0.7" && entryPointVersion !== "0.8") {
                ctx.skip()
            }

            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const error = await client
                .estimateUserOperationGas({
                    calls: [
                        {
                            to: TO_ADDRESS,
                            value: VALUE,
                            data: "0x"
                        }
                    ],
                    paymaster,
                    paymasterData: "0xdeadbeef",
                    paymasterSignature: `0x${"ab".repeat(65)}`
                } as Parameters<typeof client.estimateUserOperationGas>[0])
                .catch((err: unknown) => err)

            expect(error).toBeInstanceOf(BaseError)
            expect((error as BaseError).details).toBe(
                "paymasterSignature is only supported on EntryPoint 0.9"
            )

            const rpcError = (error as BaseError).walk(
                (e) => e instanceof RpcRequestError
            ) as RpcRequestError
            expect(rpcError.code).toBe(-32602) // ValidationErrors.InvalidFields
        })

        // viem hashes an empty paymasterSignature as present, the 0.9
        // EntryPoint as absent, so once mined the relay could not match the
        // userOp's receipt.
        test("Should reject an empty paymasterSignature on estimation and send (EntryPoint 0.9 only)", async (ctx) => {
            if (entryPointVersion !== "0.9") {
                ctx.skip()
            }

            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const calls = [{ to: TO_ADDRESS, value: VALUE, data: "0x" as Hex }]

            const estimationError = await client
                .estimateUserOperationGas({
                    calls,
                    paymaster,
                    paymasterData: "0xdeadbeef",
                    paymasterSignature: "0x"
                } as Parameters<typeof client.estimateUserOperationGas>[0])
                .catch((err: unknown) => err)

            // Prepared with a real signature, then emptied and signed, as a
            // sender would to get the userOp past every other check.
            const op = (await client.prepareUserOperation({
                calls,
                paymaster,
                paymasterData: "0xdeadbeef",
                paymasterSignature: `0x${"ab".repeat(65)}`
            } as Parameters<
                typeof client.prepareUserOperation
            >[0])) as UserOperation<"0.9">
            op.paymasterSignature = "0x"
            op.signature = await client.account.signUserOperation(op)

            const sendError = await client
                .sendUserOperation(op)
                .catch((err: unknown) => err)

            for (const error of [estimationError, sendError]) {
                expect(error).toBeInstanceOf(BaseError)
                expect((error as BaseError).details).toBe(
                    "paymasterSignature must be non-empty or omitted"
                )

                const rpcError = (error as BaseError).walk(
                    (e) => e instanceof RpcRequestError
                ) as RpcRequestError
                expect(rpcError.code).toBe(-32602) // ValidationErrors.InvalidFields
            }
        })

        // The strict request schemas parse a 0.7/0.8 userOp carrying the key
        // as the 0.9 shape; the relay drops the null so the stored userOp
        // still parses under the old schemas during a rolling deploy.
        test("Should accept an explicit null paymasterSignature before EntryPoint 0.9", async (ctx) => {
            if (entryPointVersion !== "0.7" && entryPointVersion !== "0.8") {
                ctx.skip()
            }

            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const op = (await client.prepareUserOperation({
                calls: [{ to: TO_ADDRESS, value: VALUE, data: "0x" }]
            })) as UserOperation
            op.signature = await client.account.signUserOperation(op)

            const request = {
                ...formatUserOperationRequest(op),
                paymasterSignature: null
            }

            await client.request({
                method: "eth_estimateUserOperationGas",
                params: [request, entryPoint]
            })

            const userOpHash = await client.request({
                method: "eth_sendUserOperation",
                params: [request, entryPoint]
            })
            await client.waitForUserOperationReceipt({ hash: userOpHash })
        })

        // viem hashes odd-length hex left-padded while ABI encoding puts it
        // on chain right-padded, so the request schema rejects it.
        test("Should reject odd-length callData on send and estimation", async () => {
            const client = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const op = (await client.prepareUserOperation({
                calls: [{ to: TO_ADDRESS, value: VALUE, data: "0x" }]
            })) as UserOperation
            op.signature = await client.account.signUserOperation(op)

            const request = {
                ...formatUserOperationRequest(op),
                callData: "0xabc" as Hex
            }

            for (const method of [
                "eth_sendUserOperation",
                "eth_estimateUserOperationGas"
            ] as const) {
                const error = await client
                    .request({ method, params: [request, entryPoint] })
                    .catch((err: unknown) => err)

                expect(error).toBeInstanceOf(BaseError)
                expect((error as BaseError).details).toContain(
                    "not valid hex bytes: odd number of hex digits"
                )

                // Every request-schema rejection answers
                // ValidationErrors.InvalidRequest, as upstream does.
                const rpcError = (error as BaseError).walk(
                    (e) => e instanceof RpcRequestError
                ) as RpcRequestError
                expect(rpcError.code).toBe(-32601)
            }
        })
    }
)
