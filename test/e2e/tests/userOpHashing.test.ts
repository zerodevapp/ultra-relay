import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { encodeUserOp } from "@alto/rpc/estimation/preVerificationGas/encodeUserOp"
import {
    type UserOperation,
    type UserOperation06,
    type UserOperation07,
    type UserOperation08,
    userOperationSchema
} from "@alto/types"
import { deepHexlify, getUserOpHash, toPackedUserOp } from "@alto/utils/userop"
import {
    http,
    type Address,
    BaseError,
    type ContractFunctionArgs,
    type Hex,
    RpcRequestError,
    concat,
    createClient,
    maxUint128,
    maxUint192,
    maxUint256,
    toHex
} from "viem"
import { expect, inject, test, vi } from "vitest"
import {
    getEntryPointAbi,
    getEntryPointAddress
} from "../src/utils/entrypoint.js"
import {
    getPublicClient,
    getSimple7702AccountImplementationAddress
} from "../src/utils/index.js"

// Importing src code reaches src/utils/logger, which builds a Logtail
// transport at module load when BETTER_STACK_TOKEN is set.
vi.hoisted(() => {
    process.env.BETTER_STACK_TOKEN = ""
})

// Records the EntryPoint's hash and what today's packing and preVerificationGas
// encoding return for synthetic user operations, so the switch to upstream
// Alto's viem-based versions (upstream #604, #655, #741) shows every output it
// changes. Record with RECORD_USEROP_HASHING_FIXTURE=1, then run biome format
// on the fixture.

type EntryPointVersion = "0.6" | "0.7" | "0.8"

type ExpectedChange = {
    upstream: string
    outputs: ("userOpHash" | "packedUserOp" | "pvgEncoding")[]
    kind: "accepted" | "regression" | "rejected" // regression = PR 2 must resolve it
    reason: string
}

type UserOpHashingFixture = {
    // Not a Hex: the commit as `git rev-parse HEAD` prints it.
    recordedAt: { commit: string; dirty: boolean }
    entries: {
        id: string
        entryPointVersion: EntryPointVersion
        entryPoint: Address
        chainId: number
        userOp: Record<string, unknown>
        senderCode: Hex | null
        expected: {
            userOpHash: Hex
            packedUserOp: Record<string, Hex> | null
            pvgEncoding: Hex
        }
        expectedChanges: ExpectedChange[]
    }[]
}

type FixtureEntry = UserOpHashingFixture["entries"][number]

type Sample = {
    id: string
    entryPointVersion: EntryPointVersion
    userOp: UserOperation
    senderCode?: Hex
    expectedChanges?: ExpectedChange[]
}

const recording = process.env.RECORD_USEROP_HASHING_FIXTURE === "1"
const fixtureUrl = new URL(
    "../../../src/utils/__fixtures__/userOpHashing.json",
    import.meta.url
)
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url))

const anvilRpc = inject("anvilRpc")
const publicClient = getPublicClient(anvilRpc)

// Anvil's chain id. The EntryPoint contract hashes with the node's chain id,
// so every synthetic entry uses it.
const chainId = 31337

const sender: Address = "0x1111111111111111111111111111111111111111"
const delegatedSender: Address = "0x2222222222222222222222222222222222222222"
const factory: Address = "0x3333333333333333333333333333333333333333"
const paymaster: Address = "0x4444444444444444444444444444444444444444"
const callData: Hex =
    "0xb61d27f60000000000000000000000005555555555555555555555555555555555555555000000000000000000000000000000000000000000000000000000000000000a"
const factoryData: Hex =
    "0x5fbfb9cf00000000000000000000000066666666666666666666666666666666666666660000000000000000000000000000000000000000000000000000000000000000"
const paymasterData: Hex = "0xc0ffee"
// Arbitrary bytes: hashing and encoding never validate signatures.
const signature: Hex = `0x${"ab".repeat(65)}`
// A 192-bit key of all ones in the high bits, sequence 7 in the low 64 bits.
const keyedNonce = (maxUint192 << 64n) | 7n

const smallGas = {
    callGasLimit: 100_000n,
    verificationGasLimit: 150_000n,
    preVerificationGas: 50_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n
}

// The largest value each 0.7/0.8 field holds: 16 bytes for the packed gas
// limits and fees, 32 bytes for preVerificationGas.
const maxPackedGas = {
    nonce: keyedNonce,
    callGasLimit: maxUint128,
    verificationGasLimit: maxUint128,
    preVerificationGas: maxUint256,
    maxFeePerGas: maxUint128,
    maxPriorityFeePerGas: maxUint128,
    paymaster,
    paymasterVerificationGasLimit: maxUint128,
    paymasterPostOpGasLimit: maxUint128,
    paymasterData
}

// Arbitrary r and s: hashing never validates the authorization signature.
// Nonce and yParity are non-zero because deepHexlify turns the number 0 into
// "0x", which userOperationSchema cannot parse back.
const getAuthorization = (
    entryPointVersion: EntryPointVersion
): NonNullable<UserOperation["eip7702Auth"]> => ({
    address: getSimple7702AccountImplementationAddress(entryPointVersion),
    chainId,
    nonce: 7,
    r: `0x${"12".repeat(32)}`,
    s: `0x${"34".repeat(32)}`,
    yParity: 1
})

const v06Base: UserOperation06 = {
    sender,
    nonce: 0n,
    initCode: "0x",
    callData,
    ...smallGas,
    paymasterAndData: "0x",
    signature
}

const v07Base: UserOperation07 = {
    sender,
    nonce: 0n,
    factory: null,
    factoryData: null,
    callData,
    ...smallGas,
    paymaster: null,
    paymasterVerificationGasLimit: null,
    paymasterPostOpGasLimit: null,
    paymasterData: null,
    signature
}

const v08Base: UserOperation08 = v07Base

const shortFactoryPacking: ExpectedChange = {
    upstream: "#655/#741",
    outputs: ["packedUserOp", "pvgEncoding"],
    kind: "accepted",
    reason: "upstream keeps the 2-byte 0x7702 factory when there is no factory data; we pad to 20 bytes. The EntryPoint reads both as the 7702 marker, so the hash must not change."
}

const delegatedHashRejected: ExpectedChange = {
    upstream: "#604",
    outputs: ["userOpHash"],
    kind: "rejected",
    reason: "rejected at ingress by upstream #712 (validateUserOpFields) before it is hashed; the recorded hash is the EntryPoint's and stays"
}

const samples: Sample[] = [
    { id: "v06-plain", entryPointVersion: "0.6", userOp: v06Base },
    {
        id: "v06-factory",
        entryPointVersion: "0.6",
        userOp: { ...v06Base, initCode: concat([factory, factoryData]) }
    },
    {
        id: "v06-paymaster",
        entryPointVersion: "0.6",
        userOp: {
            ...v06Base,
            nonce: 1n,
            paymasterAndData: concat([paymaster, paymasterData])
        }
    },
    {
        id: "v06-7702-auth",
        entryPointVersion: "0.6",
        userOp: { ...v06Base, eip7702Auth: getAuthorization("0.6") }
    },
    {
        id: "v06-max-gas",
        entryPointVersion: "0.6",
        userOp: {
            ...v06Base,
            nonce: keyedNonce,
            callGasLimit: maxUint256,
            verificationGasLimit: maxUint256,
            preVerificationGas: maxUint256,
            maxFeePerGas: maxUint256,
            maxPriorityFeePerGas: maxUint256
        }
    },
    { id: "v07-plain", entryPointVersion: "0.7", userOp: v07Base },
    {
        id: "v07-factory",
        entryPointVersion: "0.7",
        userOp: { ...v07Base, factory, factoryData }
    },
    {
        id: "v07-paymaster",
        entryPointVersion: "0.7",
        userOp: {
            ...v07Base,
            nonce: 1n,
            paymaster,
            paymasterVerificationGasLimit: 60_000n,
            paymasterPostOpGasLimit: 30_000n,
            paymasterData
        }
    },
    {
        id: "v07-7702-auth",
        entryPointVersion: "0.7",
        userOp: { ...v07Base, eip7702Auth: getAuthorization("0.7") }
    },
    {
        id: "v07-max-gas",
        entryPointVersion: "0.7",
        userOp: { ...v07Base, ...maxPackedGas }
    },
    { id: "v08-plain", entryPointVersion: "0.8", userOp: v08Base },
    {
        id: "v08-factory",
        entryPointVersion: "0.8",
        userOp: { ...v08Base, factory, factoryData }
    },
    {
        id: "v08-paymaster",
        entryPointVersion: "0.8",
        userOp: {
            ...v08Base,
            nonce: 1n,
            paymaster,
            paymasterVerificationGasLimit: 60_000n,
            paymasterPostOpGasLimit: 30_000n,
            paymasterData
        }
    },
    {
        id: "v08-max-gas",
        entryPointVersion: "0.8",
        userOp: { ...v08Base, ...maxPackedGas }
    },
    {
        id: "v08-7702-short-no-data-auth",
        entryPointVersion: "0.8",
        userOp: {
            ...v08Base,
            factory: "0x7702",
            eip7702Auth: getAuthorization("0.8")
        },
        expectedChanges: [shortFactoryPacking]
    },
    {
        id: "v08-7702-short-data-auth",
        entryPointVersion: "0.8",
        userOp: {
            ...v08Base,
            factory: "0x7702",
            factoryData,
            eip7702Auth: getAuthorization("0.8")
        }
    },
    {
        // Already delegated on chain, so the user operation carries no
        // authorization. Do not add one: that would change the case.
        id: "v08-7702-short-no-auth-delegated",
        entryPointVersion: "0.8",
        userOp: { ...v08Base, sender: delegatedSender, factory: "0x7702" },
        senderCode: concat([
            "0xef0100",
            getSimple7702AccountImplementationAddress(
                "0.8"
            ).toLowerCase() as Hex
        ]),
        expectedChanges: [shortFactoryPacking, delegatedHashRejected]
    }
]

function git(args: string[]): string {
    return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim()
}

async function recordEntry(sample: Sample): Promise<FixtureEntry> {
    const { userOp, entryPointVersion } = sample
    const entry: FixtureEntry = {
        id: sample.id,
        entryPointVersion,
        entryPoint: getEntryPointAddress(entryPointVersion),
        chainId,
        userOp: deepHexlify(userOp),
        senderCode: sample.senderCode ?? null,
        expected: {
            // Set below, once the entry can describe the contract call.
            userOpHash: "0x",
            packedUserOp:
                entryPointVersion === "0.6"
                    ? null
                    : deepHexlify(toPackedUserOp(userOp as UserOperation07)),
            pvgEncoding: toHex(encodeUserOp(userOp))
        },
        expectedChanges: sample.expectedChanges ?? []
    }
    // Always the EntryPoint's hash, never our own getUserOpHash: the fixture
    // is the reference the local hash is checked against, so a local
    // regression must never be recorded into it.
    entry.expected.userOpHash = await getEntryPointUserOpHash(entry)
    return entry
}

// The code the EntryPoint contract must see on the sender: the recorded
// sender code, or the delegation the authorization would install.
function getContractSenderCode(entry: FixtureEntry): Hex | null {
    if (entry.senderCode) {
        return entry.senderCode
    }
    const authorization = userOperationSchema.parse(entry.userOp).eip7702Auth
    if (!authorization) {
        return null
    }
    const delegate =
        "address" in authorization
            ? authorization.address
            : authorization.contractAddress
    return concat(["0xef0100", delegate])
}

// The EntryPoint's getUserOpHash arguments: the unpacked user operation for
// 0.6, the fixture's packed user operation for 0.7 and 0.8.
function getContractArgs(
    entry: FixtureEntry
): ContractFunctionArgs<
    ReturnType<typeof getEntryPointAbi>,
    "view",
    "getUserOpHash"
> {
    if (entry.entryPointVersion === "0.6") {
        return [userOperationSchema.parse(entry.userOp) as UserOperation06]
    }
    const packedUserOp = entry.expected.packedUserOp
    if (!packedUserOp) {
        throw new Error(`${entry.id}: no packed user operation`)
    }
    return [
        {
            sender: packedUserOp.sender,
            nonce: BigInt(packedUserOp.nonce),
            initCode: packedUserOp.initCode,
            callData: packedUserOp.callData,
            accountGasLimits: packedUserOp.accountGasLimits,
            preVerificationGas: BigInt(packedUserOp.preVerificationGas),
            gasFees: packedUserOp.gasFees,
            paymasterAndData: packedUserOp.paymasterAndData,
            signature: packedUserOp.signature
        }
    ]
}

// The hash the EntryPoint contract computes for the entry on Anvil.
function getEntryPointUserOpHash(entry: FixtureEntry): Promise<Hex> {
    const senderCode = getContractSenderCode(entry)
    return publicClient.readContract({
        address: entry.entryPoint,
        abi: getEntryPointAbi(entry.entryPointVersion),
        functionName: "getUserOpHash",
        args: getContractArgs(entry),
        stateOverride: senderCode
            ? [
                  {
                      address: entry.userOp.sender as Address,
                      code: senderCode
                  }
              ]
            : undefined
    })
}

// True when the entry flags its expected change to `output` as one of `kinds`.
const hasChangeOn = ({
    entry,
    output,
    kinds
}: {
    entry: FixtureEntry
    output: ExpectedChange["outputs"][number]
    kinds: ExpectedChange["kind"][]
}) =>
    entry.expectedChanges.some(
        (change) =>
            kinds.includes(change.kind) && change.outputs.includes(output)
    )

if (recording) {
    test("record the userOp hashing fixture", async () => {
        const entries: FixtureEntry[] = []
        for (const sample of samples) {
            const entry = await recordEntry(sample)
            // The fixture stores the user operation as eth_sendUserOperation
            // receives it; it must parse back to the same user operation.
            expect(userOperationSchema.parse(entry.userOp)).toEqual(
                sample.userOp
            )
            entries.push(entry)
        }

        const fixture: UserOpHashingFixture = {
            recordedAt: {
                commit: git(["rev-parse", "HEAD"]),
                dirty: git(["status", "--porcelain"]) !== ""
            },
            entries
        }
        mkdirSync(dirname(fileURLToPath(fixtureUrl)), { recursive: true })
        writeFileSync(fixtureUrl, `${JSON.stringify(fixture, null, 4)}\n`)
    })
} else {
    const fixture: UserOpHashingFixture = JSON.parse(
        readFileSync(fixtureUrl, "utf8")
    )
    const toCases = (entries: FixtureEntry[]) =>
        entries.map((entry) => [entry.id, entry] as const)

    test.each(toCases(fixture.entries))(
        "fixture hashes match the EntryPoint contract (%s)",
        async (_id, entry) => {
            expect(await getEntryPointUserOpHash(entry)).toBe(
                entry.expected.userOpHash
            )
        }
    )

    // Entries whose #604 change on userOpHash is flagged "rejected"
    // (v08-7702-short-no-auth-delegated) are never hashed: upstream #712
    // (ZER-1451) rejects them at ingress, checked below.
    test.each(
        toCases(
            fixture.entries.filter(
                (entry) =>
                    entry.entryPointVersion === "0.8" &&
                    !hasChangeOn({
                        entry,
                        output: "userOpHash",
                        kinds: ["regression", "rejected"]
                    })
            )
        )
    )("today's 0.8 getUserOpHash matches the fixture (%s)", (_id, entry) => {
        const userOpHash = getUserOpHash({
            userOp: userOperationSchema.parse(entry.userOp),
            entryPointAddress: entry.entryPoint,
            chainId: entry.chainId
        })

        expect(userOpHash).toBe(entry.expected.userOpHash)
    })

    const altoClient = createClient({ transport: http(inject("altoRpc")) })

    test.each(
        toCases(
            fixture.entries.filter((entry) =>
                hasChangeOn({
                    entry,
                    output: "userOpHash",
                    kinds: ["rejected"]
                })
            )
        )
    )(
        "eth_sendUserOperation rejects the fixture before hashing it (%s)",
        async (_id, entry) => {
            try {
                await altoClient.request({
                    method: "eth_sendUserOperation",
                    params: [entry.userOp, entry.entryPoint]
                })
                expect.fail("Must throw")
            } catch (err) {
                expect(err).toBeInstanceOf(BaseError)
                const error = err as BaseError

                expect(error.details).toBe(
                    "Invalid EIP-7702 userOperation: factory is 0x7702 but eip7702Auth is not provided."
                )

                const rpcError = error.walk(
                    (e) => e instanceof RpcRequestError
                ) as RpcRequestError
                expect(rpcError).toBeInstanceOf(RpcRequestError)
                expect(rpcError.code).toBe(-32602) // ValidationErrors.InvalidFields
            }
        }
    )
}
