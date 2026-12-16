import { http, type Hex, createTestClient, zeroAddress } from "viem"
import {
    type EntryPointVersion,
    UserOperationNotFoundError,
    UserOperationReceiptNotFoundError,
    entryPoint06Address,
    entryPoint07Address,
    entryPoint08Address,
    entryPoint09Address
} from "viem/account-abstraction"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { foundry } from "viem/chains"
import { beforeEach, describe, expect, inject, test } from "vitest"
import { deployPaymaster } from "../src/testPaymaster.js"
import {
    beforeEachCleanUp,
    getPimlicoClient,
    getPublicClient,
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
    "$entryPointVersion supports eth_getUserOperationByHash",
    ({ entryPoint, entryPointVersion }) => {
        const anvilRpc = inject("anvilRpc")
        const altoRpc = inject("altoRpc")

        const anvilClient = createTestClient({
            chain: foundry,
            mode: "anvil",
            transport: http(anvilRpc)
        })

        beforeEach(async () => {
            await beforeEachCleanUp({ anvilRpc, altoRpc })
        })

        test("Return null if hash not found", async () => {
            const bundlerClient = getPimlicoClient({
                entryPointVersion,
                altoRpc
            })

            const hash =
                "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

            await expect(async () => {
                await bundlerClient.getUserOperation({
                    hash
                })
            }).rejects.toThrow(UserOperationNotFoundError)
        })

        test("Pending UserOperation should return null", async () => {
            const smartAccountClient = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            await anvilClient.setAutomine(false)
            await anvilClient.mine({ blocks: 1 })

            const hash = await smartAccountClient.sendUserOperation({
                calls: [
                    {
                        to: "0x23B608675a2B2fB1890d3ABBd85c5775c51691d5",
                        data: "0x",
                        value: 0n
                    }
                ]
            })

            await new Promise((resolve) => setTimeout(resolve, 1500))

            await expect(async () => {
                await smartAccountClient.getUserOperationReceipt({
                    hash
                })
            }).rejects.toThrow(UserOperationReceiptNotFoundError)

            await anvilClient.setAutomine(true)
        })

        test("Return userOperation, entryPoint, blockNum, blockHash, txHash for mined tx", async () => {
            const smartAccountClient = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const hash = await smartAccountClient.sendUserOperation({
                calls: [
                    {
                        to: "0x23B608675a2B2fB1890d3ABBd85c5775c51691d5",
                        data: "0x",
                        value: 0n
                    }
                ]
            })

            await new Promise((resolve) => setTimeout(resolve, 1500))

            const response = await smartAccountClient.getUserOperation({
                hash
            })

            expect(response).not.toBeNull()
            expect(response?.entryPoint).toBe(entryPoint)
            expect(response?.blockHash).not.toBeUndefined()
            expect(response?.transactionHash).not.toBeUndefined()
        })

        // viem's Simple7702 account sends factory "0x7702" with empty
        // factoryData, which upstream #741 packs as the 2-byte initCode
        // 0x7702. The lookup must unpack it back to the short marker.
        test("returns a short-form 0x7702 userOp without factoryData", async (ctx) => {
            // The 0x7702 factory marker exists from EntryPoint 0.8.
            if (entryPointVersion === "0.6" || entryPointVersion === "0.7") {
                ctx.skip()
            }

            await setBundlingMode({ mode: "manual", altoRpc })

            const privateKey = generatePrivateKey()
            const owner = privateKeyToAccount(privateKey)
            const smartAccountClient = await getSmartAccountClient({
                entryPointVersion,
                privateKey,
                anvilRpc,
                altoRpc,
                use7702: true
            })

            const authorization = await owner.signAuthorization({
                chainId: foundry.id,
                nonce: await getPublicClient(anvilRpc).getTransactionCount({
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

            await sendBundleNow({ altoRpc })

            const receipt =
                await smartAccountClient.waitForUserOperationReceipt({ hash })
            expect(receipt.success).toBe(true)

            const response = await smartAccountClient.getUserOperation({
                hash
            })

            expect(response.entryPoint).toBe(entryPoint)
            expect(response.userOperation.factory).toBe("0x7702")
            expect(response.userOperation.factoryData).toBeUndefined()
        })

        // The 0.9 EntryPoint receives paymasterSignature packed into
        // paymasterAndData; the lookup must split it back into the fields the
        // client sent.
        test("returns the sent paymasterData and paymasterSignature", async (ctx) => {
            if (entryPointVersion !== "0.9") {
                ctx.skip()
            }

            const paymaster = await deployPaymaster({ entryPoint, anvilRpc })
            const smartAccountClient = await getSmartAccountClient({
                entryPointVersion,
                anvilRpc,
                altoRpc
            })

            const paymasterData: Hex = "0xdeadbeef"
            const paymasterSignature: Hex = `0x${"ab".repeat(65)}`

            const hash = await smartAccountClient.sendUserOperation({
                calls: [
                    {
                        to: zeroAddress,
                        data: "0x",
                        value: 0n
                    }
                ],
                paymaster,
                paymasterData,
                paymasterSignature
            } as Parameters<typeof smartAccountClient.sendUserOperation>[0])

            const receipt =
                await smartAccountClient.waitForUserOperationReceipt({ hash })
            expect(receipt.success).toBe(true)

            const response = await smartAccountClient.getUserOperation({
                hash
            })

            expect(response.entryPoint).toBe(entryPoint)
            expect(response.userOperation.paymaster).toBe(paymaster)
            expect(response.userOperation.paymasterData).toBe(paymasterData)
            expect(response.userOperation.paymasterSignature).toBe(
                paymasterSignature
            )
        })
    }
)
