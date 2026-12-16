import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { execa } from "execa"
import {
    http,
    type Address,
    type Hex,
    createTestClient,
    parseEther
} from "viem"
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts"
import { foundry } from "viem/chains"
import { beforeEach, describe, expect, inject, test } from "vitest"
import {
    DEFAULT_DETERMINISTIC_DEPLOYER,
    SIMULATIONS_CONTRACT_NAMES,
    computeSimulationsAddresses
} from "../../../src/scripts/preDeploySimulationsCore"
import altoConfig from "../alto-config.json" with { type: "json" }
import { beforeEachCleanUp, getPublicClient } from "../src/utils/index.js"

const rootDirectory = fileURLToPath(new URL("../../..", import.meta.url))

// At startup the harness's Alto deploys the simulation contracts with this
// key through src/cli/deploySimulationsContract.ts, at the default
// deterministic deployer (alto-config.json does not set one).
const altoUtilityAddress = privateKeyToAddress(
    altoConfig["utility-private-key"] as Hex
)

const header =
    "service,chainId,rpcUrlEnv,utilityAddress,deterministicDeployer,addressesInConfig"

// The pre-deploy script (ZER-1452) must predict the addresses the relay's own
// startup deploy uses; a wrong prediction would leave the rollout's utility
// wallet checks pointing at the wrong contracts.
describe("pre-deploy simulations script", () => {
    const anvilRpc = inject("anvilRpc")
    const altoRpc = inject("altoRpc")
    const publicClient = getPublicClient(anvilRpc)

    beforeEach(async () => {
        await beforeEachCleanUp({ anvilRpc, altoRpc })
    })

    const hasCode = async (address: Address) => {
        const code = await publicClient.getCode({ address })
        return code !== undefined && code !== "0x"
    }

    // Runs the CLI as an operator would, with only the RPC URL (and a key
    // when given) in its environment.
    async function runScript({
        service,
        utilityAddress,
        args = [],
        privateKey,
        rpcUrl = anvilRpc
    }: {
        service: string
        utilityAddress: Address
        args?: string[]
        privateKey?: Hex
        rpcUrl?: string
    }) {
        const directory = mkdtempSync(join(tmpdir(), "pre-deploy-"))
        const input = join(directory, "input.csv")
        const output = join(directory, "output.csv")
        writeFileSync(
            input,
            `${header}\n${service},31337,LOCAL_ANVIL_RPC_URL,${utilityAddress},,no\n`
        )
        const result = await execa(
            "tsx",
            [
                "--tsconfig",
                "src/tsconfig.json",
                "src/scripts/preDeploySimulations.mts",
                "--input",
                input,
                "--output",
                output,
                ...args
            ],
            {
                cwd: rootDirectory,
                env: {
                    PATH: process.env.PATH,
                    HOME: process.env.HOME,
                    TMPDIR: process.env.TMPDIR,
                    LOCAL_ANVIL_RPC_URL: rpcUrl,
                    ...(privateKey ? { UTILITY_PRIVATE_KEY: privateKey } : {})
                },
                extendEnv: false,
                reject: false
            }
        )
        const outputCsv = readFileSync(output, "utf8")
        const [columns, values] = outputCsv.trim().split("\n")
        const cells = values.split(",")
        return {
            exitCode: result.exitCode,
            stdout: result.stdout,
            everything: `${result.stdout}\n${result.stderr}\n${outputCsv}`,
            lastLine: result.stdout.trim().split("\n").at(-1),
            row: Object.fromEntries(
                columns
                    .split(",")
                    .map((column, index) => [column, cells[index]])
            )
        }
    }

    test("predicts the addresses where Alto deployed its simulation contracts", async () => {
        const addresses = computeSimulationsAddresses({
            utilityAddress: altoUtilityAddress,
            deterministicDeployer: DEFAULT_DETERMINISTIC_DEPLOYER
        })
        for (const name of SIMULATIONS_CONTRACT_NAMES) {
            expect(await hasCode(addresses[name]), name).toBe(true)
        }
    })

    test("predicts empty addresses for a utility address the relay never used", async () => {
        const addresses = computeSimulationsAddresses({
            utilityAddress: privateKeyToAddress(generatePrivateKey()),
            deterministicDeployer: DEFAULT_DETERMINISTIC_DEPLOYER
        })
        for (const name of SIMULATIONS_CONTRACT_NAMES) {
            expect(await hasCode(addresses[name]), name).toBe(false)
        }
    })

    test("--assert-deployed passes for Alto's utility address", async () => {
        const run = await runScript({
            service: "alto-e2e",
            utilityAddress: altoUtilityAddress,
            args: ["--assert-deployed"]
        })
        expect(run.stdout).not.toContain("ASSERT_FAILED")
        expect(run.lastLine).toBe("PRE_DEPLOY_DONE")
        expect(run.exitCode).toBe(0)
        const addresses = computeSimulationsAddresses({
            utilityAddress: altoUtilityAddress,
            deterministicDeployer: DEFAULT_DETERMINISTIC_DEPLOYER
        })
        for (const name of SIMULATIONS_CONTRACT_NAMES) {
            expect(run.row[`${name}Address`]).toBe(addresses[name])
            expect(run.row[`${name}Deployed`]).toBe("yes")
        }
        expect(run.row).toMatchObject({
            deployerDeployed: "yes",
            mandatoryMissing: "0",
            missingCount: "0",
            estimatedCostWei: "0",
            error: ""
        })
        expect(run.everything).not.toContain(anvilRpc)
    })

    test("reports missing contracts and fails --assert-deployed for a utility address the relay never used", async () => {
        const utilityAddress = privateKeyToAddress(generatePrivateKey())

        const readOnly = await runScript({ service: "unused", utilityAddress })
        expect(readOnly.lastLine).toBe("PRE_DEPLOY_DONE")
        expect(readOnly.row).toMatchObject({
            deployerDeployed: "yes",
            utilityBalanceWei: "0",
            mandatoryMissing: "2",
            missingCount: "4",
            enoughBalance: "no",
            error: ""
        })
        expect(BigInt(readOnly.row.estimatedCostWei)).toBeGreaterThan(0n)

        const asserted = await runScript({
            service: "unused",
            utilityAddress,
            args: ["--assert-deployed"]
        })
        expect(asserted.stdout).toContain(
            "ASSERT_FAILED unused PimlicoSimulations"
        )
        expect(asserted.stdout).toContain(
            "ASSERT_FAILED unused EntryPointSimulations07"
        )
        expect(asserted.lastLine).toBe("PRE_DEPLOY_FAILED")
        expect(asserted.exitCode).toBe(1)
    })

    test("--deploy deploys the missing contracts at the predicted addresses", async () => {
        const privateKey = generatePrivateKey()
        const utilityAddress = privateKeyToAddress(privateKey)
        await createTestClient({
            chain: foundry,
            mode: "anvil",
            transport: http(anvilRpc)
        }).setBalance({ address: utilityAddress, value: parseEther("10") })

        const run = await runScript({
            service: "fresh",
            utilityAddress,
            args: ["--deploy", "--service", "fresh"],
            privateKey
        })
        expect(run.lastLine).toBe("PRE_DEPLOY_DONE")
        expect(run.exitCode).toBe(0)
        expect(run.stdout.match(/^DEPLOYED fresh /gm)).toHaveLength(4)
        expect(run.row).toMatchObject({ missingCount: "0", error: "" })
        const addresses = computeSimulationsAddresses({
            utilityAddress,
            deterministicDeployer: DEFAULT_DETERMINISTIC_DEPLOYER
        })
        for (const name of SIMULATIONS_CONTRACT_NAMES) {
            expect(await hasCode(addresses[name]), name).toBe(true)
        }
        expect(run.everything).not.toContain(privateKey.slice(2))
        expect(run.everything).not.toContain(anvilRpc)
    })
    test("keeps an unreachable RPC's URL out of the error output", async () => {
        const run = await runScript({
            service: "unreachable",
            utilityAddress: altoUtilityAddress,
            rpcUrl: "http://127.0.0.1:1/some-secret-token"
        })
        expect(run.stdout).toContain("ROW_ERROR unreachable ")
        expect(run.row.error).not.toBe("")
        expect(run.lastLine).toBe("PRE_DEPLOY_FAILED")
        expect(run.exitCode).toBe(1)
        expect(run.everything).not.toContain("some-secret-token")
    })

    // Some servers and gateways echo the request back in their error page
    // ("The requested URL /v2/<key> was not found"); viem passes a non-JSON
    // body on as the error's details.
    test("keeps the URL parts an RPC echoes back out of the error output", async () => {
        const server = createServer((request, response) => {
            // text/plain, not text/html: echoing the request into an HTML page
            // is reflected XSS to CodeQL; viem reads either body as text
            response.writeHead(404, { "content-type": "text/plain" })
            response.end(
                `The requested URL ${request.url} was not found (authorization ${request.headers.authorization})`
            )
        })
        await new Promise<void>((resolve) =>
            server.listen(0, "127.0.0.1", resolve)
        )
        const { port } = server.address() as AddressInfo
        try {
            const run = await runScript({
                service: "echoing",
                utilityAddress: altoUtilityAddress,
                rpcUrl: `http://rpc-user:rpc-password@127.0.0.1:${port}/v2/some-secret-token?apikey=some-secret-query-value`
            })
            expect(run.stdout).toContain("ROW_ERROR echoing ")
            expect(run.lastLine).toBe("PRE_DEPLOY_FAILED")
            expect(run.exitCode).toBe(1)
            // The server's own words still reach the operator.
            expect(run.row.error).toContain(
                "The requested URL <redacted> was not found"
            )
            for (const secret of [
                "some-secret-token",
                "some-secret-query-value",
                "rpc-password",
                btoa("rpc-user:rpc-password")
            ]) {
                expect(run.everything).not.toContain(secret)
            }
        } finally {
            await new Promise((resolve) => server.close(resolve))
        }
    })
})
