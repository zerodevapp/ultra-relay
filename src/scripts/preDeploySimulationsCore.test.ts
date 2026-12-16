import { readFileSync } from "node:fs"
import type { Logger } from "pino"
import {
    type Address,
    type Hex,
    HttpRequestError,
    concat,
    getAddress,
    getContractAddress,
    keccak256,
    toHex
} from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { describe, expect, test, vi } from "vitest"
import { deploySimulationsContract } from "../cli/deploySimulationsContract"
import entryPointSimulations07Json from "../contracts/EntryPointSimulations.sol/EntryPointSimulations07.json" with {
    type: "json"
}
import entryPointSimulations08Json from "../contracts/EntryPointSimulations.sol/EntryPointSimulations08.json" with {
    type: "json"
}
import entryPointSimulations09Json from "../contracts/EntryPointSimulations.sol/EntryPointSimulations09.json" with {
    type: "json"
}
import pimlicoSimulationsJson from "../contracts/PimlicoSimulations.sol/PimlicoSimulations.json" with {
    type: "json"
}
import {
    type ChainReader,
    DEFAULT_DETERMINISTIC_DEPLOYER,
    OUTPUT_COLUMNS,
    type ServiceInspection,
    type ServiceRow,
    type SimulationsContractName,
    computeSimulationsAddresses,
    deployMissingSimulations,
    describeError,
    findAssertFailures,
    formatOutputRow,
    getDeployData,
    inspectService,
    parseServiceRows,
    retryRateLimitedFetch,
    rpcUrlSecrets
} from "./preDeploySimulationsCore"

// Importing deploySimulationsContract reaches utils/logger, which builds a
// Logtail transport at module load when BETTER_STACK_TOKEN is set.
vi.hoisted(() => {
    process.env.BETTER_STACK_TOKEN = ""
})

const header =
    "service,chainId,rpcUrlEnv,utilityAddress,deterministicDeployer,addressesInConfig"

const utilityAddress: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
const customDeployer: Address = "0x1111111111111111111111111111111111111111"

const artifacts: Record<SimulationsContractName, Hex> = {
    PimlicoSimulations: pimlicoSimulationsJson.bytecode.object as Hex,
    EntryPointSimulations07: entryPointSimulations07Json.bytecode.object as Hex,
    EntryPointSimulations08: entryPointSimulations08Json.bytecode.object as Hex,
    EntryPointSimulations09: entryPointSimulations09Json.bytecode.object as Hex
}
const contractNames = Object.keys(artifacts) as SimulationsContractName[]

const row: ServiceRow = {
    service: "relay-a",
    chainId: 31337,
    rpcUrlEnv: "RPC_URL_A",
    utilityAddress,
    deterministicDeployer: getAddress(DEFAULT_DETERMINISTIC_DEPLOYER),
    addressesInConfig: false
}

// The contract a deploy transaction's data creates.
const contractOf = (data: Hex) => {
    const name = contractNames.find(
        (candidate) =>
            getDeployData({ name: candidate, utilityAddress }) === data
    )
    if (!name) {
        throw new Error("not a simulations deploy")
    }
    return name
}

// A chain where only the given addresses have code. Every call is recorded.
function mockChain({
    chainId = row.chainId,
    withCode,
    balance = 0n,
    gasPrice = 2n,
    gasPerDeploy = 1_000n,
    estimateFailures = {}
}: {
    chainId?: number
    withCode: Address[]
    balance?: bigint
    gasPrice?: bigint
    gasPerDeploy?: bigint
    estimateFailures?: Partial<Record<SimulationsContractName, Error>>
}) {
    const codeAt = new Set(withCode.map((address) => address.toLowerCase()))
    const calls = {
        getCode: vi.fn(async ({ address }: { address: Address }) =>
            codeAt.has(address.toLowerCase()) ? ("0x60" as Hex) : undefined
        ),
        getBalance: vi.fn(async () => balance),
        getGasPrice: vi.fn(async () => gasPrice),
        estimateGas: vi.fn(
            ({ data }: { account: Address; to: Address; data: Hex }) => {
                const failure = estimateFailures[contractOf(data)]
                return failure
                    ? Promise.reject(failure)
                    : Promise.resolve(gasPerDeploy)
            }
        )
    }
    const client: ChainReader = { getChainId: async () => chainId, ...calls }
    return { client, calls }
}

describe("computeSimulationsAddresses", () => {
    test("matches viem's CREATE2 formula over each committed artifact", () => {
        for (const deterministicDeployer of [
            DEFAULT_DETERMINISTIC_DEPLOYER,
            customDeployer
        ]) {
            const addresses = computeSimulationsAddresses({
                utilityAddress,
                deterministicDeployer
            })
            for (const name of contractNames) {
                expect(addresses[name]).toBe(
                    getContractAddress({
                        opcode: "CREATE2",
                        bytecode: artifacts[name],
                        salt: keccak256(utilityAddress),
                        from: deterministicDeployer
                    })
                )
            }
        }
    })

    test("matches the addresses the relay's deploySimulationsContract uses", async () => {
        const account = privateKeyToAccount(generatePrivateKey())
        const logger = { error: vi.fn() } as unknown as Logger
        // Every address has code, so the relay returns its computed
        // addresses without sending anything.
        const publicClient = {
            getCode: async () => "0x60"
        } as unknown as Parameters<
            typeof deploySimulationsContract
        >[0]["publicClient"]

        for (const deterministicDeployer of [
            DEFAULT_DETERMINISTIC_DEPLOYER,
            customDeployer
        ]) {
            const relay = await deploySimulationsContract({
                logger,
                publicClient,
                args: {
                    utilityPrivateKey: account,
                    deterministicDeployerAddress: deterministicDeployer
                } as unknown as Parameters<
                    typeof deploySimulationsContract
                >[0]["args"]
            })
            // The CSV may hold the utility address in lower case.
            const script = computeSimulationsAddresses({
                utilityAddress: account.address.toLowerCase() as Address,
                deterministicDeployer
            })
            expect(script).toEqual({
                PimlicoSimulations: relay.pimlicoSimulationContract,
                EntryPointSimulations07: relay.entrypointSimulationContractV7,
                EntryPointSimulations08: relay.entrypointSimulationContractV8,
                EntryPointSimulations09: relay.entrypointSimulationContractV9
            })
        }
    })
})

describe("parseServiceRows", () => {
    test("parses rows and defaults a blank deterministicDeployer", () => {
        const rows = parseServiceRows(
            [
                header,
                `relay-a,31337,RPC_URL_A,${utilityAddress.toLowerCase()},,no`,
                `Relay B,84532,RPC_URL_B,${utilityAddress},${customDeployer},yes`,
                ""
            ].join("\n")
        )
        expect(rows).toEqual([
            row,
            {
                service: "Relay B",
                chainId: 84532,
                rpcUrlEnv: "RPC_URL_B",
                utilityAddress,
                deterministicDeployer: customDeployer,
                addressesInConfig: true
            }
        ])
        expect(rows[0].deterministicDeployer.toLowerCase()).toBe(
            "0x4e59b44847b379578588920ca78fbf26c0b4956c"
        )
    })

    test("rejects a different header", () => {
        expect(() =>
            parseServiceRows("service,chainId,rpcUrl,utilityAddress\n")
        ).toThrow(/header/)
    })

    test("rejects a bad address, naming the row", () => {
        expect(() =>
            parseServiceRows(`${header}\nrelay-a,31337,RPC_URL_A,0x1234,,no\n`)
        ).toThrow(/line 2 \(service "relay-a"\).*utilityAddress/)
        expect(() =>
            parseServiceRows(
                `${header}\nrelay-a,31337,RPC_URL_A,${utilityAddress},0xnope,no\n`
            )
        ).toThrow(/line 2 \(service "relay-a"\).*deterministicDeployer/)
    })

    test("rejects a non-numeric chain id, naming the row", () => {
        expect(() =>
            parseServiceRows(
                `${header}\nrelay-a,base,RPC_URL_A,${utilityAddress},,no\n`
            )
        ).toThrow(/line 2 \(service "relay-a"\).*chainId/)
    })

    test.each([
        [
            "utilityAddress",
            (key: string) => `relay-a,31337,RPC_URL_A,${key},,no`
        ],
        [
            "deterministicDeployer",
            (key: string) =>
                `relay-a,31337,RPC_URL_A,${utilityAddress},${key},no`
        ],
        [
            "chainId",
            (key: string) => `relay-a,${key},RPC_URL_A,${utilityAddress},,no`
        ],
        [
            "addressesInConfig",
            (key: string) => `relay-a,31337,RPC_URL_A,${utilityAddress},,${key}`
        ]
    ])("does not echo a pasted key from %s", (column, makeLine) => {
        const key = "ab".repeat(32)
        let message = ""
        try {
            parseServiceRows(`${header}\n${makeLine(key)}\n`)
        } catch (error) {
            message = (error as Error).message
        }
        expect(message).toMatch(
            new RegExp(`line 2 \\(service "relay-a"\\).*${column}`)
        )
        expect(message).not.toContain(key)
    })

    test("rejects a duplicate service, naming the row", () => {
        const line = `relay-a,31337,RPC_URL_A,${utilityAddress},,no`
        expect(() => parseServiceRows(`${header}\n${line}\n${line}\n`)).toThrow(
            /line 3 \(service "relay-a"\).*duplicate/
        )
    })

    test("rejects an RPC URL in rpcUrlEnv without echoing it", () => {
        const url = "https://rpc.example/v2/secret-api-key"
        let message = ""
        try {
            parseServiceRows(
                `${header}\nrelay-a,31337,${url},${utilityAddress},,no\n`
            )
        } catch (error) {
            message = (error as Error).message
        }
        expect(message).toMatch(/line 2 \(service "relay-a"\).*rpcUrlEnv/)
        expect(message).not.toContain("secret-api-key")
    })

    test("rejects an addressesInConfig other than yes or no", () => {
        expect(() =>
            parseServiceRows(
                `${header}\nrelay-a,31337,RPC_URL_A,${utilityAddress},,maybe\n`
            )
        ).toThrow(/line 2 \(service "relay-a"\).*addressesInConfig/)
    })

    test("accepts the committed template", () => {
        const template = readFileSync(
            new URL("./preDeploySimulations.template.csv", import.meta.url),
            "utf8"
        )
        expect(parseServiceRows(template).length).toBeGreaterThan(0)
    })
})

describe("inspectService", () => {
    const addresses = computeSimulationsAddresses(row)

    test("errors on a chain id mismatch and reads nothing else", async () => {
        const { client, calls } = mockChain({ chainId: 1, withCode: [] })
        await expect(inspectService({ row, client })).rejects.toThrow(
            /chain id 1.*31337/
        )
        for (const call of Object.values(calls)) {
            expect(call).not.toHaveBeenCalled()
        }
    })

    test("reports the estimate as unavailable when the deployer has no code", async () => {
        const { client, calls } = mockChain({ withCode: [], balance: 10n })
        const inspection = await inspectService({ row, client })
        expect(inspection.deployerDeployed).toBe(false)
        expect(inspection.missing).toEqual(contractNames)
        expect(inspection.estimatedCostWei).toBe("unavailable")
        expect(inspection.enoughBalance).toBe("unknown")
        expect(calls.estimateGas).not.toHaveBeenCalled()
    })

    test("estimates the relay's deploy transaction for each missing contract", async () => {
        const { client, calls } = mockChain({
            withCode: [
                row.deterministicDeployer,
                addresses.PimlicoSimulations,
                addresses.EntryPointSimulations09
            ],
            balance: 8_000n,
            gasPrice: 2n,
            gasPerDeploy: 1_000n
        })
        const inspection = await inspectService({ row, client })
        expect(inspection.deployed).toEqual({
            PimlicoSimulations: true,
            EntryPointSimulations07: false,
            EntryPointSimulations08: false,
            EntryPointSimulations09: true
        })
        expect(inspection.missing).toEqual([
            "EntryPointSimulations07",
            "EntryPointSimulations08"
        ])
        expect(inspection.mandatoryMissing).toBe(1)
        expect(inspection.utilityBalanceWei).toBe(8_000n)
        // Two deploys of 1000 gas at 2 wei.
        expect(inspection.estimatedCostWei).toBe(4_000n)
        // The balance must cover twice the estimate.
        expect(inspection.enoughBalance).toBe(true)
        const salt = keccak256(utilityAddress)
        expect(calls.estimateGas.mock.calls.map(([args]) => args)).toEqual([
            {
                account: utilityAddress,
                to: row.deterministicDeployer,
                data: concat([salt, artifacts.EntryPointSimulations07])
            },
            {
                account: utilityAddress,
                to: row.deterministicDeployer,
                data: concat([salt, artifacts.EntryPointSimulations08])
            }
        ])
    })

    test("reports an optional contract's failed estimate and continues", async () => {
        const reason = new Error("init code reverted")
        const { client } = mockChain({
            withCode: [row.deterministicDeployer],
            balance: 11_999n,
            estimateFailures: { EntryPointSimulations08: reason }
        })
        const inspection = await inspectService({ row, client })
        expect(inspection.missing).toEqual(contractNames)
        expect(inspection.mandatoryMissing).toBe(2)
        expect(inspection.optionalEstimateFailures).toEqual([
            { name: "EntryPointSimulations08", error: reason }
        ])
        // The three estimated deploys: 1000 gas each at 2 wei.
        expect(inspection.estimatedCostWei).toBe(6_000n)
        expect(inspection.enoughBalance).toBe(false)
    })

    test("errors the row when a mandatory contract's estimate fails", async () => {
        const { client } = mockChain({
            withCode: [row.deterministicDeployer],
            estimateFailures: {
                EntryPointSimulations07: new Error("out of gas")
            }
        })
        const error = await inspectService({ row, client }).catch(
            (rejection: unknown) => rejection
        )
        expect(describeError({ error, secrets: [] })).toBe(
            "could not estimate the EntryPointSimulations07 deploy: out of gas"
        )
    })

    test("needs twice the estimate for enoughBalance", async () => {
        const { client } = mockChain({
            withCode: [row.deterministicDeployer],
            balance: 15_999n,
            gasPrice: 2n,
            gasPerDeploy: 1_000n
        })
        const inspection = await inspectService({ row, client })
        expect(inspection.estimatedCostWei).toBe(8_000n)
        expect(inspection.enoughBalance).toBe(false)
    })

    test("costs nothing when every contract is deployed", async () => {
        const { client, calls } = mockChain({
            withCode: [row.deterministicDeployer, ...Object.values(addresses)]
        })
        const inspection = await inspectService({ row, client })
        expect(inspection.missing).toEqual([])
        expect(inspection.mandatoryMissing).toBe(0)
        expect(inspection.estimatedCostWei).toBe(0n)
        expect(inspection.enoughBalance).toBe(true)
        expect(calls.estimateGas).not.toHaveBeenCalled()
    })
})

describe("findAssertFailures", () => {
    const addresses = computeSimulationsAddresses(row)
    const inspect = (withCode: Address[]) =>
        inspectService({
            row,
            client: mockChain({
                withCode: [row.deterministicDeployer, ...withCode]
            }).client
        })

    test("fails when a mandatory predicted address has no code", async () => {
        const inspection = await inspect([
            addresses.EntryPointSimulations07,
            addresses.EntryPointSimulations08
        ])
        expect(findAssertFailures({ row, inspection })).toEqual([
            "PimlicoSimulations"
        ])
    })

    test("passes when every mandatory predicted address has code", async () => {
        // 0.8 and 0.9 are optional at relay startup.
        const inspection = await inspect([
            addresses.PimlicoSimulations,
            addresses.EntryPointSimulations07
        ])
        expect(findAssertFailures({ row, inspection })).toEqual([])
    })

    test("skips a row whose addresses come from its config", async () => {
        const inspection = await inspect([])
        expect(
            findAssertFailures({
                row: { ...row, addressesInConfig: true },
                inspection
            })
        ).toEqual([])
    })
})

describe("deployMissingSimulations", () => {
    const hashOf = (name: SimulationsContractName) => keccak256(toHex(name))

    function mockDeployClients({
        accountAddress = utilityAddress,
        withCode = [row.deterministicDeployer],
        sendFailures = {},
        reverted = []
    }: {
        accountAddress?: Address
        withCode?: Address[]
        sendFailures?: Partial<Record<SimulationsContractName, Error>>
        reverted?: SimulationsContractName[]
    }) {
        const { client } = mockChain({ withCode })
        // The contracts each send was for, in order, and where it went.
        const sent: SimulationsContractName[] = []
        const sentTo: Address[] = []
        const sendTransaction = vi.fn(
            ({ to, data }: { to: Address; data: Hex }) => {
                const name = contractOf(data)
                sent.push(name)
                sentTo.push(to)
                const failure = sendFailures[name]
                return failure
                    ? Promise.reject(failure)
                    : Promise.resolve(hashOf(name))
            }
        )
        const publicClient = {
            ...client,
            waitForTransactionReceipt: vi.fn(async ({ hash }: { hash: Hex }) =>
                reverted.some((name) => hashOf(name) === hash)
                    ? { status: "reverted" as const }
                    : { status: "success" as const }
            )
        }
        return {
            publicClient,
            walletClient: {
                account: { address: accountAddress },
                sendTransaction
            },
            sendTransaction,
            sent,
            sentTo
        }
    }

    test("deploys the mandatory contracts first, then the optional ones", async () => {
        const { publicClient, walletClient, sent, sentTo } = mockDeployClients(
            {}
        )
        const optionalFailures = await deployMissingSimulations({
            row,
            publicClient,
            walletClient,
            report: vi.fn()
        })
        expect(sent).toEqual([
            "PimlicoSimulations",
            "EntryPointSimulations07",
            "EntryPointSimulations08",
            "EntryPointSimulations09"
        ])
        expect(new Set(sentTo)).toEqual(new Set([row.deterministicDeployer]))
        expect(optionalFailures).toEqual([])
    })

    test("reports a failed optional deploy and continues", async () => {
        const sendFailure = new Error("init code reverted")
        const { publicClient, walletClient, sent } = mockDeployClients({
            sendFailures: { EntryPointSimulations08: sendFailure },
            reverted: ["EntryPointSimulations09"]
        })
        const report = vi.fn()
        const optionalFailures = await deployMissingSimulations({
            row,
            publicClient,
            walletClient,
            report
        })
        expect(sent).toEqual([
            "PimlicoSimulations",
            "EntryPointSimulations07",
            "EntryPointSimulations08",
            "EntryPointSimulations09"
        ])
        expect(report).toHaveBeenCalledWith(
            "OPTIONAL_DEPLOY_FAILED EntryPointSimulations08 init code reverted"
        )
        expect(report).toHaveBeenCalledWith(
            `OPTIONAL_DEPLOY_FAILED EntryPointSimulations09 transaction ${hashOf("EntryPointSimulations09")} reverted`
        )
        expect(optionalFailures.map(({ name }) => name)).toEqual([
            "EntryPointSimulations08",
            "EntryPointSimulations09"
        ])
    })

    test("stops at a failed mandatory deploy", async () => {
        const { publicClient, walletClient, sent } = mockDeployClients({
            reverted: ["EntryPointSimulations07"]
        })
        const error = await deployMissingSimulations({
            row,
            publicClient,
            walletClient,
            report: vi.fn()
        }).catch((rejection: unknown) => rejection)
        expect(describeError({ error, secrets: [] })).toBe(
            `the EntryPointSimulations07 deploy failed: transaction ${hashOf("EntryPointSimulations07")} reverted`
        )
        expect(sent).toEqual(["PimlicoSimulations", "EntryPointSimulations07"])
    })

    test("refuses a key whose address is not the row's utility address", async () => {
        const other = privateKeyToAccount(generatePrivateKey()).address
        const { publicClient, walletClient, sendTransaction } =
            mockDeployClients({ accountAddress: other })
        await expect(
            deployMissingSimulations({
                row,
                publicClient,
                walletClient,
                report: vi.fn()
            })
        ).rejects.toThrow(/UTILITY_PRIVATE_KEY.*utilityAddress/)
        expect(sendTransaction).not.toHaveBeenCalled()
    })

    test("refuses when the deterministic deployer has no code", async () => {
        const { publicClient, walletClient, sendTransaction } =
            mockDeployClients({ withCode: [] })
        await expect(
            deployMissingSimulations({
                row,
                publicClient,
                walletClient,
                report: vi.fn()
            })
        ).rejects.toThrow(/deterministic deployer/)
        expect(sendTransaction).not.toHaveBeenCalled()
    })
})

describe("describeError", () => {
    test("keeps the RPC's error text but never the RPC URL", () => {
        const url = "https://rpc.example/v2/secret-api-key"
        const error = new HttpRequestError({
            url,
            status: 429,
            details: `Too Many Requests from ${url}`
        })
        expect(error.message).toContain("secret-api-key")
        const message = describeError({ error, secrets: [url] })
        expect(message).toBe(
            "HTTP request failed. Too Many Requests from <redacted>"
        )
        expect(message).not.toContain("secret-api-key")
        expect(message).not.toContain("\n")
        expect(message).not.toContain(",")
    })
})

describe("rpcUrlSecrets", () => {
    test("redacts every part of the URL an RPC may echo back", () => {
        const url =
            "https://rpc-user:rpc-password@rpc.example/v2/path-secret-token?apikey=query-secret-value&chain=base"
        const basicToken = btoa("rpc-user:rpc-password")
        const echoed = [
            "The requested URL /v2/path-secret-token?apikey=query-secret-value was not found",
            "invalid API key path-secret-token",
            "unknown apikey query-secret-value",
            "user rpc-user with password rpc-password rejected",
            `Basic ${basicToken}`,
            `while calling ${url}`
        ].join(" | ")
        const message = describeError({
            error: new Error(echoed),
            secrets: rpcUrlSecrets(url)
        })
        for (const secret of [
            "path-secret-token",
            "query-secret-value",
            "rpc-user",
            "rpc-password",
            basicToken
        ]) {
            expect(message).not.toContain(secret)
        }
        // The echoed path lacks &chain=base, so the path and the apikey pair
        // are removed as two pieces; the server's own words remain.
        expect(message).toContain(
            "The requested URL <redacted>?<redacted> was not found"
        )
    })

    test("redacts a query value in its encoded and decoded forms", () => {
        const message = describeError({
            error: new Error("bad key secret+value== and secret%2Bvalue%3D%3D"),
            secrets: rpcUrlSecrets(
                "https://rpc.example/rpc?key=secret%2Bvalue%3D%3D"
            )
        })
        expect(message).toBe("bad key <redacted> and <redacted>")
    })

    test("holds the whole URL and no empty or short token", () => {
        const url = "http://127.0.0.1:1/v2?id=1"
        const secrets = rpcUrlSecrets(url)
        expect(secrets).toContain(url)
        expect(secrets).toContain("/v2?id=1")
        for (const secret of secrets) {
            expect(secret.length).toBeGreaterThanOrEqual(6)
        }
    })
})

describe("retryRateLimitedFetch", () => {
    const answer = (statuses: number[]) =>
        vi.fn(async () => new Response(null, { status: statuses.shift() }))

    test("resends a rate-limited request until it is answered", async () => {
        const fetchFn = answer([429, 429, 200])
        const response = await retryRateLimitedFetch({
            fetchFn,
            delaysMs: [0, 0, 0]
        })("http://rpc.test", { method: "POST", body: "{}" })
        expect(response.status).toBe(200)
        expect(fetchFn).toHaveBeenCalledTimes(3)
        expect(fetchFn).toHaveBeenLastCalledWith("http://rpc.test", {
            method: "POST",
            body: "{}"
        })
    })

    test("returns the last rate-limited answer after the last delay", async () => {
        const fetchFn = answer([429, 429, 429, 200])
        const response = await retryRateLimitedFetch({
            fetchFn,
            delaysMs: [0, 0]
        })("http://rpc.test")
        expect(response.status).toBe(429)
        expect(fetchFn).toHaveBeenCalledTimes(3)
    })

    test("does not resend other failures", async () => {
        const fetchFn = answer([500, 200])
        const response = await retryRateLimitedFetch({
            fetchFn,
            delaysMs: [0]
        })("http://rpc.test")
        expect(response.status).toBe(500)
        expect(fetchFn).toHaveBeenCalledTimes(1)
    })
})

describe("formatOutputRow", () => {
    test("writes the input columns, then each contract, then the totals", () => {
        expect(OUTPUT_COLUMNS.join(",")).toBe(
            [
                header,
                "PimlicoSimulationsAddress,PimlicoSimulationsDeployed",
                "EntryPointSimulations07Address,EntryPointSimulations07Deployed",
                "EntryPointSimulations08Address,EntryPointSimulations08Deployed",
                "EntryPointSimulations09Address,EntryPointSimulations09Deployed",
                "deployerDeployed,utilityBalanceWei,mandatoryMissing,missingCount,estimatedCostWei,enoughBalance,error"
            ].join(",")
        )
        const addresses = computeSimulationsAddresses(row)
        const inspection: ServiceInspection = {
            addresses,
            deployed: {
                PimlicoSimulations: true,
                EntryPointSimulations07: false,
                EntryPointSimulations08: false,
                EntryPointSimulations09: false
            },
            deployerDeployed: true,
            utilityBalanceWei: 5n,
            missing: [
                "EntryPointSimulations07",
                "EntryPointSimulations08",
                "EntryPointSimulations09"
            ],
            mandatoryMissing: 1,
            estimatedCostWei: "unavailable",
            enoughBalance: "unknown",
            optionalEstimateFailures: []
        }
        expect(formatOutputRow({ row, inspection }).split(",")).toEqual([
            "relay-a",
            "31337",
            "RPC_URL_A",
            utilityAddress,
            getAddress(DEFAULT_DETERMINISTIC_DEPLOYER),
            "no",
            addresses.PimlicoSimulations,
            "yes",
            addresses.EntryPointSimulations07,
            "no",
            addresses.EntryPointSimulations08,
            "no",
            addresses.EntryPointSimulations09,
            "no",
            "yes",
            "5",
            "1",
            "3",
            "unavailable",
            "unknown",
            ""
        ])
        expect(
            formatOutputRow({ row, error: "env RPC_URL_A is not set" }).split(
                ","
            )
        ).toEqual([
            "relay-a",
            "31337",
            "RPC_URL_A",
            utilityAddress,
            getAddress(DEFAULT_DETERMINISTIC_DEPLOYER),
            "no",
            ...new Array(14).fill(""),
            "env RPC_URL_A is not set"
        ])
    })

    test("marks notes with note: and leaves the row error unmarked", () => {
        const errorColumn = (args: { error?: string; notes?: string[] }) =>
            formatOutputRow({ row, ...args })
                .split(",")
                .at(-1)
        expect(
            errorColumn({
                notes: [
                    "EntryPointSimulations08 estimate unavailable: reverted"
                ]
            })
        ).toBe("note: EntryPointSimulations08 estimate unavailable: reverted")
        expect(
            errorColumn({
                error: "the PimlicoSimulations deploy failed: reverted",
                notes: [
                    "EntryPointSimulations08 deploy failed: a",
                    "EntryPointSimulations09 deploy failed: b"
                ]
            })
        ).toBe(
            "the PimlicoSimulations deploy failed: reverted; note: EntryPointSimulations08 deploy failed: a; note: EntryPointSimulations09 deploy failed: b"
        )
        expect(errorColumn({})).toBe("")
    })
})
