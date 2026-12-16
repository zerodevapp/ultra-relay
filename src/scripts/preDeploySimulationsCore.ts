// Logic for the ZER-1452 pre-deploy script (preDeploySimulations.mts): where
// a relay will deploy its simulation contracts, what is already there, and
// what deploying the rest costs. The chain is reached only through the small
// client types below, so tests can stand in for it.
//
// The address formula and the deploy transaction must stay exactly those of
// src/cli/deploySimulationsContract.ts: salt = keccak256(utility address),
// CREATE2 through the deterministic deployer over the committed artifact's
// bytecode, deploy data = concat([salt, bytecode]). The unit test runs the
// relay's own function next to these to catch drift.

import {
    type Address,
    BaseError,
    type Hash,
    type Hex,
    concat,
    getAddress,
    getContractAddress,
    isAddress,
    isAddressEqual,
    keccak256
} from "viem"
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

export type SimulationsContractName =
    | "PimlicoSimulations"
    | "EntryPointSimulations07"
    | "EntryPointSimulations08"
    | "EntryPointSimulations09"

// The relay's deploy order.
export const SIMULATIONS_CONTRACT_NAMES: readonly SimulationsContractName[] = [
    "PimlicoSimulations",
    "EntryPointSimulations07",
    "EntryPointSimulations08",
    "EntryPointSimulations09"
]

// Relay startup fails without these (PimlicoSimulations throws, the 0.7
// deploy has no try/catch). 0.8 and 0.9 failures are only logged.
export const MANDATORY_CONTRACT_NAMES: readonly SimulationsContractName[] = [
    "PimlicoSimulations",
    "EntryPointSimulations07"
]

// The relay's default for --deterministic-deployer-address.
export const DEFAULT_DETERMINISTIC_DEPLOYER: Address =
    "0x4e59b44847b379578588920ca78fbf26c0b4956c"

// enoughBalance asks for twice the estimate: the relay's transactions offer
// viem's max fee (1.2 x base fee + tip) rather than the gas price, OP-stack
// chains add an L1 data fee the estimate leaves out, and prices move before
// the rollout.
const BALANCE_HEADROOM_MULTIPLIER = 2n

const SIMULATIONS_BYTECODE: Record<SimulationsContractName, Hex> = {
    PimlicoSimulations: pimlicoSimulationsJson.bytecode.object as Hex,
    EntryPointSimulations07: entryPointSimulations07Json.bytecode.object as Hex,
    EntryPointSimulations08: entryPointSimulations08Json.bytecode.object as Hex,
    EntryPointSimulations09: entryPointSimulations09Json.bytecode.object as Hex
}

export const INPUT_COLUMNS = [
    "service",
    "chainId",
    "rpcUrlEnv",
    "utilityAddress",
    "deterministicDeployer",
    "addressesInConfig"
] as const

export const OUTPUT_COLUMNS: readonly string[] = [
    ...INPUT_COLUMNS,
    ...SIMULATIONS_CONTRACT_NAMES.flatMap((name) => [
        `${name}Address`,
        `${name}Deployed`
    ]),
    "deployerDeployed",
    "utilityBalanceWei",
    "mandatoryMissing",
    "missingCount",
    "estimatedCostWei",
    "enoughBalance",
    "error"
]

export type ServiceRow = {
    service: string
    chainId: number
    // Name of the environment variable that holds the RPC URL.
    rpcUrlEnv: string
    utilityAddress: Address
    deterministicDeployer: Address
    // The service pins its simulation contract addresses in its config, so
    // it does not use the deployed ones.
    addressesInConfig: boolean
}

// The chain reads the script makes. A viem PublicClient satisfies it.
export type ChainReader = {
    getChainId: () => Promise<number>
    getCode: (args: { address: Address }) => Promise<Hex | undefined>
    getBalance: (args: { address: Address }) => Promise<bigint>
    getGasPrice: () => Promise<bigint>
    estimateGas: (args: {
        account: Address
        to: Address
        data: Hex
    }) => Promise<bigint>
}

export type ServiceInspection = {
    addresses: Record<SimulationsContractName, Address>
    deployed: Record<SimulationsContractName, boolean>
    deployerDeployed: boolean
    utilityBalanceWei: bigint
    missing: SimulationsContractName[]
    mandatoryMissing: number
    // Covers the missing contracts whose deploy could be estimated.
    estimatedCostWei: bigint | "unavailable"
    enoughBalance: boolean | "unknown"
    // Optional contracts whose deploy could not be estimated.
    optionalEstimateFailures: ContractFailure[]
}

export type ContractFailure = {
    name: SimulationsContractName
    error: unknown
}

const isMandatory = (name: SimulationsContractName) =>
    MANDATORY_CONTRACT_NAMES.includes(name)

function mapContracts<T>(
    value: (name: SimulationsContractName) => T
): Record<SimulationsContractName, T> {
    return {
        PimlicoSimulations: value("PimlicoSimulations"),
        EntryPointSimulations07: value("EntryPointSimulations07"),
        EntryPointSimulations08: value("EntryPointSimulations08"),
        EntryPointSimulations09: value("EntryPointSimulations09")
    }
}

const getSalt = (utilityAddress: Address) => keccak256(utilityAddress)

// The one address formula, for the committed bytecode or any other.
export function computeCreate2Address({
    bytecode,
    utilityAddress,
    deterministicDeployer
}: {
    bytecode: Hex
    utilityAddress: Address
    deterministicDeployer: Address
}): Address {
    return getContractAddress({
        opcode: "CREATE2",
        bytecode,
        salt: getSalt(utilityAddress),
        from: deterministicDeployer
    })
}

export function computeSimulationsAddresses({
    utilityAddress,
    deterministicDeployer
}: {
    utilityAddress: Address
    deterministicDeployer: Address
}): Record<SimulationsContractName, Address> {
    return mapContracts((name) =>
        computeCreate2Address({
            bytecode: SIMULATIONS_BYTECODE[name],
            utilityAddress,
            deterministicDeployer
        })
    )
}

// The data of the relay's deploy transaction, sent to the deterministic
// deployer.
export function getDeployData({
    name,
    utilityAddress
}: {
    name: SimulationsContractName
    utilityAddress: Address
}): Hex {
    return concat([getSalt(utilityAddress), SIMULATIONS_BYTECODE[name]])
}

const lineBreak = /\r?\n/
const positiveInteger = /^[1-9][0-9]*$/
const environmentVariableName = /^[A-Za-z_][A-Za-z0-9_]*$/

// One data row, already split into trimmed cells. Throws a problem without
// the row's location, which the caller adds.
function parseRow(cells: string[]): ServiceRow {
    if (cells.length !== INPUT_COLUMNS.length) {
        throw new Error(
            `expected ${INPUT_COLUMNS.length} columns, found ${cells.length}`
        )
    }
    const [service, chainId, rpcUrlEnv, utility, deployer, inConfig] = cells
    if (service === "") {
        throw new Error("service is empty")
    }
    if (!(positiveInteger.test(chainId) && Number.isSafeInteger(+chainId))) {
        throw new Error("chainId must be a positive integer")
    }
    // No error below echoes a cell: it may be an RPC URL or a key pasted by mistake.
    if (!environmentVariableName.test(rpcUrlEnv)) {
        throw new Error(
            "rpcUrlEnv must name an environment variable (letters, digits, underscores), not hold the RPC URL"
        )
    }
    if (!isAddress(utility)) {
        throw new Error("utilityAddress must be a 0x-prefixed 20-byte address")
    }
    if (deployer !== "" && !isAddress(deployer)) {
        throw new Error(
            "deterministicDeployer must be empty or a 0x-prefixed 20-byte address"
        )
    }
    const addressesInConfig = inConfig.toLowerCase()
    if (addressesInConfig !== "yes" && addressesInConfig !== "no") {
        throw new Error("addressesInConfig must be yes or no")
    }
    return {
        service,
        chainId: Number(chainId),
        rpcUrlEnv,
        utilityAddress: getAddress(utility),
        deterministicDeployer: getAddress(
            deployer === "" ? DEFAULT_DETERMINISTIC_DEPLOYER : deployer
        ),
        addressesInConfig: addressesInConfig === "yes"
    }
}

export function parseServiceRows(csv: string): ServiceRow[] {
    const lines = csv.split(lineBreak)
    const headerIndex = lines.findIndex((line) => line.trim() !== "")
    const header =
        headerIndex === -1
            ? ""
            : lines[headerIndex]
                  .split(",")
                  .map((cell) => cell.trim())
                  .join(",")
    if (header !== INPUT_COLUMNS.join(",")) {
        throw new Error(`the CSV header must be ${INPUT_COLUMNS.join(",")}`)
    }

    const rows: ServiceRow[] = []
    const firstLineOfService = new Map<string, number>()
    for (let index = headerIndex + 1; index < lines.length; index++) {
        if (lines[index].trim() === "") {
            continue
        }
        const lineNumber = index + 1
        const cells = lines[index].split(",").map((cell) => cell.trim())
        const location = `line ${lineNumber} (service "${cells[0]}")`
        let row: ServiceRow
        try {
            row = parseRow(cells)
        } catch (error) {
            throw new Error(`${location}: ${(error as Error).message}`)
        }
        const firstLine = firstLineOfService.get(row.service)
        if (firstLine !== undefined) {
            throw new Error(
                `${location}: duplicate service, first on line ${firstLine}`
            )
        }
        firstLineOfService.set(row.service, lineNumber)
        rows.push(row)
    }
    return rows
}

// The relay's isContractDeployed.
async function hasCode({
    client,
    address
}: {
    client: ChainReader
    address: Address
}): Promise<boolean> {
    const code = await client.getCode({ address })
    return code !== undefined && code !== "0x"
}

export async function inspectService({
    row,
    client
}: {
    row: ServiceRow
    client: ChainReader
}): Promise<ServiceInspection> {
    const chainId = await client.getChainId()
    if (chainId !== row.chainId) {
        throw new Error(
            `the RPC reports chain id ${chainId}, the row says ${row.chainId}`
        )
    }

    // One request at a time: public RPCs rate-limit bursts.
    const addresses = computeSimulationsAddresses(row)
    const deployerDeployed = await hasCode({
        client,
        address: row.deterministicDeployer
    })
    const utilityBalanceWei = await client.getBalance({
        address: row.utilityAddress
    })
    const deployed = mapContracts(() => false)
    for (const name of SIMULATIONS_CONTRACT_NAMES) {
        deployed[name] = await hasCode({ client, address: addresses[name] })
    }
    const missing = SIMULATIONS_CONTRACT_NAMES.filter((name) => !deployed[name])

    let estimatedCostWei: bigint | "unavailable" = 0n
    const optionalEstimateFailures: ContractFailure[] = []
    if (missing.length > 0 && !deployerDeployed) {
        // Estimating a call to an empty address would underestimate.
        estimatedCostWei = "unavailable"
    } else if (missing.length > 0) {
        let gas = 0n
        for (const name of missing) {
            try {
                gas += await client.estimateGas({
                    account: row.utilityAddress,
                    to: row.deterministicDeployer,
                    data: getDeployData({
                        name,
                        utilityAddress: row.utilityAddress
                    })
                })
            } catch (error) {
                // As at relay startup: a mandatory contract decides the row,
                // a failed optional one (0.8, 0.9) is only reported.
                if (isMandatory(name)) {
                    throw new Error(`could not estimate the ${name} deploy`, {
                        cause: error
                    })
                }
                optionalEstimateFailures.push({ name, error })
            }
        }
        estimatedCostWei = gas * (await client.getGasPrice())
    }

    return {
        addresses,
        deployed,
        deployerDeployed,
        utilityBalanceWei,
        missing,
        mandatoryMissing: missing.filter(isMandatory).length,
        estimatedCostWei,
        enoughBalance:
            estimatedCostWei === "unavailable"
                ? "unknown"
                : utilityBalanceWei >=
                  estimatedCostWei * BALANCE_HEADROOM_MULTIPLIER,
        optionalEstimateFailures
    }
}

// The mandatory contracts a row that relies on the relay's own deploy still
// lacks. Run after a relay on the new build has started, it proves the
// predicted addresses are the ones the relay used.
export function findAssertFailures({
    row,
    inspection
}: {
    row: ServiceRow
    inspection: ServiceInspection
}): SimulationsContractName[] {
    if (row.addressesInConfig) {
        return []
    }
    return MANDATORY_CONTRACT_NAMES.filter((name) => !inspection.deployed[name])
}

// Sends the relay's deploy transaction for each missing contract in the
// relay's order, which puts the mandatory contracts first. As at relay
// startup, a failed mandatory deploy stops (throws) and a failed optional one
// is reported as OPTIONAL_DEPLOY_FAILED and skipped. Returns the optional
// failures.
export async function deployMissingSimulations({
    row,
    publicClient,
    walletClient,
    report
}: {
    row: ServiceRow
    publicClient: ChainReader & {
        waitForTransactionReceipt: (args: {
            hash: Hash
        }) => Promise<{ status: "success" | "reverted" }>
    }
    walletClient: {
        account: { address: Address }
        sendTransaction: (args: { to: Address; data: Hex }) => Promise<Hash>
    }
    report: (line: string) => void
}): Promise<ContractFailure[]> {
    const keyAddress = walletClient.account.address
    if (!isAddressEqual(keyAddress, row.utilityAddress)) {
        throw new Error(
            `UTILITY_PRIVATE_KEY belongs to ${keyAddress}, not to the row's utilityAddress ${row.utilityAddress}`
        )
    }
    const inspection = await inspectService({ row, client: publicClient })
    if (!inspection.deployerDeployed) {
        throw new Error(
            `the deterministic deployer ${row.deterministicDeployer} has no code on chain ${row.chainId}`
        )
    }
    const optionalFailures: ContractFailure[] = []
    for (const name of inspection.missing) {
        try {
            const hash = await walletClient.sendTransaction({
                to: row.deterministicDeployer,
                data: getDeployData({
                    name,
                    utilityAddress: row.utilityAddress
                })
            })
            report(`DEPLOY_SENT ${row.service} ${name} tx=${hash}`)
            const receipt = await publicClient.waitForTransactionReceipt({
                hash
            })
            if (receipt.status !== "success") {
                throw new Error(`transaction ${hash} reverted`)
            }
            report(
                `DEPLOYED ${row.service} ${name} ${inspection.addresses[name]}`
            )
        } catch (error) {
            if (isMandatory(name)) {
                throw new Error(`the ${name} deploy failed`, { cause: error })
            }
            // The caller's report removes its secrets from the line.
            report(
                `OPTIONAL_DEPLOY_FAILED ${name} ${describeError({ error, secrets: [] })}`
            )
            optionalFailures.push({ name, error })
        }
    }
    return optionalFailures
}

type FetchFn = (
    input: string | URL | Request,
    init?: RequestInit
) => Promise<Response>

// A fetch for viem's http transport that resends a request answered with
// HTTP 429. The RPC did not process it, so resending is safe, sends included.
// viem retries some providers' rate-limit codes, not all (OnFinality's public
// endpoints answer 429 with JSON-RPC code -32029 at one request a second).
export function retryRateLimitedFetch({
    fetchFn = fetch,
    delaysMs = [1_000, 2_000, 3_000, 4_000]
}: {
    fetchFn?: FetchFn
    delaysMs?: readonly number[]
} = {}): FetchFn {
    return async (input, init) => {
        let response = await fetchFn(input, init)
        for (const delayMs of delaysMs) {
            if (response.status !== 429) {
                break
            }
            await response.body?.cancel()
            await new Promise((resolve) => setTimeout(resolve, delayMs))
            response = await fetchFn(input, init)
        }
        return response
    }
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const controlCharacters = /[\x00-\x1f\x7f]+/g

// An error and the errors that caused it, as one line.
function errorText(error: unknown): string {
    if (error instanceof BaseError) {
        return [error.shortMessage, error.details]
            .filter((part, index, parts) =>
                part ? parts.indexOf(part) === index : false
            )
            .join(" ")
    }
    if (error instanceof Error) {
        return error.cause === undefined
            ? error.message
            : `${error.message}: ${errorText(error.cause)}`
    }
    return String(error)
}

// Parts of an RPC URL shorter than this are not treated as secrets: replacing
// them everywhere would garble ordinary words, addresses and numbers.
const MIN_SECRET_LENGTH = 6

const decodeSafely = (value: string) => {
    try {
        return decodeURIComponent(value)
    } catch {
        return value
    }
}

// The RPC URL and every part of it that may carry a credential: its path and
// query, each path segment, query parameter and value, the user name and
// password, and the Basic token viem sends for them. An RPC server may echo
// any of these in an error (a 404 page naming the path, "invalid API key
// <key>"), which viem passes on as the error's details.
export function rpcUrlSecrets(url: string): string[] {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        return [url]
    }
    const username = decodeSafely(parsed.username)
    const password = decodeSafely(parsed.password)
    const query = parsed.search.slice(1)
    const parts = [
        parsed.href,
        `${parsed.pathname}${parsed.search}`,
        parsed.pathname,
        query,
        ...parsed.pathname.split("/"),
        ...query
            .split("&")
            .flatMap((pair) => [pair, pair.slice(pair.indexOf("=") + 1)]),
        ...parsed.searchParams.values(),
        parsed.username,
        parsed.password,
        username === "" ? "" : btoa(`${username}:${password}`)
    ]
    const candidates = parts.flatMap((part) => [part, decodeSafely(part)])
    return [
        ...new Set([
            url,
            ...candidates.filter((part) => part.length >= MIN_SECRET_LENGTH)
        ])
    ]
}

// Replaces each secret with <redacted>, longest first, so a secret that
// contains another is removed whole. Empty secrets are ignored.
export function redact({
    text,
    secrets
}: {
    text: string
    secrets: readonly string[]
}): string {
    return secrets
        .filter((secret) => secret !== "")
        .sort((a, b) => b.length - a.length)
        .reduce(
            (result, secret) => result.replaceAll(secret, "<redacted>"),
            text
        )
}

// One CSV-safe line. viem's shortMessage and details (the RPC's own error
// text) leave out the request URL that its full message carries; secrets are
// also removed wherever they appear.
export function describeError({
    error,
    secrets
}: {
    error: unknown
    secrets: readonly string[]
}): string {
    return toCell(redact({ text: errorText(error), secrets }))
}

const toCell = (value: string) =>
    value.replace(controlCharacters, " ").replaceAll(",", ";").trim()

const yesNo = (value: boolean) => (value ? "yes" : "no")

// The error column holds why the row failed, unmarked, then each note (about
// an optional contract, which does not fail the row) marked "note: ".
export function formatOutputRow({
    row,
    inspection,
    error = "",
    notes = []
}: {
    row: ServiceRow
    inspection?: ServiceInspection
    error?: string
    notes?: readonly string[]
}): string {
    const input = [
        row.service,
        String(row.chainId),
        row.rpcUrlEnv,
        row.utilityAddress,
        row.deterministicDeployer,
        yesNo(row.addressesInConfig)
    ]
    const results = inspection
        ? [
              ...SIMULATIONS_CONTRACT_NAMES.flatMap((name) => [
                  inspection.addresses[name],
                  yesNo(inspection.deployed[name])
              ]),
              yesNo(inspection.deployerDeployed),
              String(inspection.utilityBalanceWei),
              String(inspection.mandatoryMissing),
              String(inspection.missing.length),
              String(inspection.estimatedCostWei),
              inspection.enoughBalance === "unknown"
                  ? "unknown"
                  : yesNo(inspection.enoughBalance)
          ]
        : OUTPUT_COLUMNS.slice(INPUT_COLUMNS.length, -1).map(() => "")
    const errorColumn = [error, ...notes.map((note) => `note: ${note}`)]
        .filter((part) => part !== "")
        .join("; ")
    return [...input, ...results, toCell(errorColumn)].join(",")
}
