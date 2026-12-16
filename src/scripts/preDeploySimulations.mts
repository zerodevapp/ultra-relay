// Pre-deploy the relay's simulation contracts, one relay service at a time
// (ZER-1452).
//
// The EntryPoint 0.9 build changes all four simulation contracts
// (PimlicoSimulations, EntryPointSimulations07/08/09), so they get new
// CREATE2 addresses. A relay deploys them at its first start on the new
// build, paying from its utility wallet (src/cli/deploySimulationsContract.ts).
// PimlicoSimulations and EntryPointSimulations07 are mandatory: the relay does
// not start without them, so a relay whose utility wallet cannot pay for them
// crash-loops. EntryPointSimulations08 and 09 are optional: the relay logs a
// failed deploy and starts. For each service in a CSV, this script prints and
// writes the predicted addresses, which are deployed, whether the
// deterministic deployer exists, the utility balance and the estimated cost
// of the missing deploys; it can deploy them before rollout.
//
// Run from the repo root:
//   pnpm exec tsx --tsconfig src/tsconfig.json src/scripts/preDeploySimulations.mts --input <csv> --output <csv>
// Options:
//   --service <name>    only that row
//   --assert-deployed   after a relay on the new build has started: fail
//                       unless every addressesInConfig=no row has both
//                       mandatory contracts at the predicted addresses
//                       (prints ASSERT_FAILED <service> <contract>)
//   --deploy --service <name>
//                       send the relay's deploy transaction for each missing
//                       contract from the key in UTILITY_PRIVATE_KEY, which
//                       must belong to the row's utilityAddress. Mandatory
//                       contracts go first and a failure stops the run; a
//                       failed optional deploy prints
//                       OPTIONAL_DEPLOY_FAILED <contract> <reason> and the
//                       run continues
//
// Input columns (preDeploySimulations.template.csv):
//   service, chainId, rpcUrlEnv (the name of the environment variable that
//   holds the RPC URL, so the CSV holds no secrets), utilityAddress,
//   deterministicDeployer (blank: the relay's default 0x4e59…956c),
//   addressesInConfig (yes when the service pins its simulation contract
//   addresses in its config, so it does not use these).
// Output columns: the input columns, then <contract>Address and
// <contract>Deployed for each contract, then deployerDeployed,
// utilityBalanceWei, mandatoryMissing, missingCount, estimatedCostWei,
// enoughBalance and error.
//   estimatedCostWei: gas estimate x gas price for the missing contracts.
//     unavailable when the deployer has no code. An optional contract whose
//     estimate fails is left out of it (OPTIONAL_ESTIMATE_FAILED on stdout,
//     the reason in error); a mandatory one fails the row.
//   enoughBalance: yes when the utility balance covers twice
//     estimatedCostWei. The margin is there because the relay's transactions
//     must be covered at viem's max fee (1.2 x base fee + tip), not at the gas
//     price; OP-stack chains such as Base add an L1 data fee the estimate
//     leaves out; and prices move between this check and the rollout.
//   error: why the row failed (unmarked), then one "note: " entry per
//     optional contract that could not be estimated or deployed; notes do not
//     fail the row. Entries are separated by "; ".
//
// The script reads only the process environment (no .env file) and never
// prints or writes an RPC URL, any part of one that may hold a credential
// (path, query values, user name, password; parts under 6 characters
// excepted), or the private key, even when the RPC echoes them in an error. It sends one request at a
// time and resends rate-limited (HTTP 429) ones, so a public RPC works,
// slowly. Its last line is PRE_DEPLOY_DONE only when every row succeeded
// (optional contracts aside); otherwise PRE_DEPLOY_FAILED and exit code 1.
//
// The addresses assume production images build the same bytecode as the
// committed artifacts (spec D9: the Dockerfile's builder stage rebuilds the
// contracts and must match them). --assert-deployed on the first relay that
// starts on the new build proves it end to end.

import { readFileSync, writeFileSync } from "node:fs"
import { parseArgs } from "node:util"
import {
    http,
    type Account,
    type Chain,
    type Hex,
    createPublicClient,
    createWalletClient,
    defineChain
} from "viem"
import { privateKeyToAccount } from "viem/accounts"
import {
    type ContractFailure,
    MANDATORY_CONTRACT_NAMES,
    OUTPUT_COLUMNS,
    SIMULATIONS_CONTRACT_NAMES,
    type ServiceInspection,
    type ServiceRow,
    deployMissingSimulations,
    describeError,
    findAssertFailures,
    formatOutputRow,
    inspectService,
    parseServiceRows,
    redact,
    retryRateLimitedFetch,
    rpcUrlSecrets
} from "./preDeploySimulationsCore"

// Every RPC URL (with each part that may carry a credential) and key the run
// has read, removed from anything printed or written.
const secrets: string[] = []

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const controlCharacters = /[\x00-\x1f\x7f]/g

// Lines carry RPC-derived text, so control characters are printed escaped.
// Secrets are removed again here, whatever the line's source.
const print = (line: string) =>
    process.stdout.write(
        `${redact({ text: line, secrets }).replace(
            controlCharacters,
            (character) =>
                `\\x${character.charCodeAt(0).toString(16).padStart(2, "0")}`
        )}\n`
    )

const errorText = (error: unknown) => describeError({ error, secrets })

const privateKeyFormat = /^0x[0-9a-fA-F]{64}$/

function readUtilityAccount(): Account {
    const key = process.env.UTILITY_PRIVATE_KEY ?? ""
    if (!privateKeyFormat.test(key)) {
        throw new Error(
            "UTILITY_PRIVATE_KEY must hold a 0x-prefixed 32-byte private key"
        )
    }
    secrets.push(key, key.slice(2))
    return privateKeyToAccount(key as Hex)
}

function readRpcUrl(row: ServiceRow): string {
    const url = process.env[row.rpcUrlEnv]
    if (!url) {
        throw new Error(`environment variable ${row.rpcUrlEnv} is not set`)
    }
    secrets.push(...rpcUrlSecrets(url))
    return url
}

async function processRow({
    row,
    account
}: {
    row: ServiceRow
    account?: Account
}): Promise<{
    inspection?: ServiceInspection
    // Fails the row.
    error?: string
    // Optional contracts (0.8, 0.9) that could not be estimated or deployed;
    // they do not fail the row, as they do not stop the relay starting.
    notes: string[]
}> {
    let url: string
    try {
        url = readRpcUrl(row)
    } catch (error) {
        return { error: errorText(error), notes: [] }
    }
    // Only the id matters: viem checks it against the RPC before signing.
    const chain: Chain = defineChain({
        id: row.chainId,
        name: `chain ${row.chainId}`,
        nativeCurrency: { name: "native", symbol: "NATIVE", decimals: 18 },
        rpcUrls: { default: { http: [] } }
    })
    // The timeout covers retryRateLimitedFetch's backoff (10 s at most).
    const transport = http(url, {
        fetchFn: retryRateLimitedFetch(),
        timeout: 30_000
    })
    const publicClient = createPublicClient({ chain, transport })

    let error: string | undefined
    let optionalDeployFailures: ContractFailure[] = []
    if (account) {
        const walletClient = createWalletClient({ account, chain, transport })
        try {
            optionalDeployFailures = await deployMissingSimulations({
                row,
                publicClient,
                walletClient: {
                    account,
                    sendTransaction: ({ to, data }) =>
                        walletClient.sendTransaction({ to, data })
                },
                report: print
            })
        } catch (deployError) {
            error = `deploy failed: ${errorText(deployError)}`
        }
    }

    const notes = optionalDeployFailures.map(
        ({ name, error: deployError }) =>
            `${name} deploy failed: ${errorText(deployError)}`
    )
    try {
        const inspection = await inspectService({ row, client: publicClient })
        for (const failure of inspection.optionalEstimateFailures) {
            if (
                !optionalDeployFailures.some(
                    ({ name }) => name === failure.name
                )
            ) {
                notes.push(
                    `${failure.name} estimate unavailable: ${errorText(failure.error)}`
                )
            }
        }
        if (account && !error && inspection.mandatoryMissing > 0) {
            error = `mandatory contracts still missing after deploy: ${inspection.missing.filter((name) => MANDATORY_CONTRACT_NAMES.includes(name)).join(" ")}`
        }
        return { inspection, error, notes }
    } catch (inspectError) {
        return { error: error ?? errorText(inspectError), notes }
    }
}

// Prints the row's result. Returns whether the row succeeded.
function reportRow({
    row,
    inspection,
    error,
    assertDeployed
}: {
    row: ServiceRow
    inspection?: ServiceInspection
    error?: string
    assertDeployed: boolean
}): boolean {
    if (inspection) {
        print(
            `ROW ${row.service} chainId=${row.chainId} deployerDeployed=${inspection.deployerDeployed} mandatoryMissing=${inspection.mandatoryMissing} missingCount=${inspection.missing.length} utilityBalanceWei=${inspection.utilityBalanceWei} estimatedCostWei=${inspection.estimatedCostWei} enoughBalance=${inspection.enoughBalance}`
        )
        for (const name of SIMULATIONS_CONTRACT_NAMES) {
            print(
                `  ${name} ${inspection.addresses[name]} deployed=${inspection.deployed[name]}`
            )
        }
        for (const { name, error } of inspection.optionalEstimateFailures) {
            print(
                `OPTIONAL_ESTIMATE_FAILED ${row.service} ${name} ${errorText(error)}`
            )
        }
    }
    if (error !== undefined) {
        print(`ROW_ERROR ${row.service} ${error}`)
    }
    const assertFailures =
        assertDeployed && inspection
            ? findAssertFailures({ row, inspection })
            : []
    for (const name of assertFailures) {
        print(`ASSERT_FAILED ${row.service} ${name}`)
    }
    return error === undefined && assertFailures.length === 0
}

function readOptions() {
    const { values } = parseArgs({
        options: {
            input: { type: "string" },
            output: { type: "string" },
            service: { type: "string" },
            "assert-deployed": { type: "boolean", default: false },
            deploy: { type: "boolean", default: false }
        }
    })
    const { input, output, service } = values
    const deploy = values.deploy === true
    const assertDeployed = values["assert-deployed"] === true
    if (!(input && output)) {
        throw new Error("--input <csv> and --output <csv> are required")
    }
    if (deploy && !service) {
        throw new Error("--deploy needs --service <name>")
    }
    if (deploy && assertDeployed) {
        throw new Error("use --deploy or --assert-deployed, not both")
    }
    return { input, output, service, deploy, assertDeployed }
}

async function main(): Promise<boolean> {
    const { input, output, service, deploy, assertDeployed } = readOptions()
    // Before the CSV is read: a key pasted into it must never be printed.
    const utilityKey = process.env.UTILITY_PRIVATE_KEY ?? ""
    if (utilityKey !== "") {
        secrets.push(utilityKey, utilityKey.replace(/^0x/, ""))
    }
    const rows = parseServiceRows(readFileSync(input, "utf8")).filter(
        (row) => service === undefined || row.service === service
    )
    if (rows.length === 0) {
        throw new Error(`the CSV has no row for service "${service ?? "*"}"`)
    }
    const account = deploy ? readUtilityAccount() : undefined
    const mode = deploy
        ? "deploy"
        : assertDeployed
          ? "assert-deployed"
          : "read-only"
    print(`pre-deploy mode=${mode} rows=${rows.length}`)

    const lines = [OUTPUT_COLUMNS.join(",")]
    let failedRows = 0
    for (const row of rows) {
        const { inspection, error, notes } = await processRow({ row, account })
        lines.push(
            formatOutputRow({
                row,
                inspection,
                error,
                notes
            })
        )
        if (!reportRow({ row, inspection, error, assertDeployed })) {
            failedRows++
        }
    }

    writeFileSync(output, `${lines.join("\n")}\n`)
    print(`wrote ${rows.length} rows to ${output} failedRows=${failedRows}`)
    return failedRows === 0
}

let succeeded = false
try {
    succeeded = await main()
} catch (error) {
    print(`FATAL ${errorText(error)}`)
}
// Exit only after the final line is flushed, so a pipe never loses it.
process.stdout.write(
    succeeded ? "PRE_DEPLOY_DONE\n" : "PRE_DEPLOY_FAILED\n",
    () => process.exit(succeeded ? 0 : 1)
)
