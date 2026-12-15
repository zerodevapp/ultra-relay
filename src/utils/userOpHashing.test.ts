import { readFileSync } from "node:fs"
import { type UserOperation07, userOperationSchema } from "@alto/types"
import type { Address, Hex, PublicClient } from "viem"
import { toHex } from "viem"
import { describe, expect, test, vi } from "vitest"
import { encodeUserOp } from "./preVerificationGasCalulator"
import {
    deepHexlify,
    getUserOpHash,
    toPackedUserOp,
    toUnpackedUserOp
} from "./userop"

// Importing userop reaches utils/logger, which builds a Logtail transport at
// module load when BETTER_STACK_TOKEN is set.
vi.hoisted(() => {
    process.env.BETTER_STACK_TOKEN = ""
})

// Regression net for the switch to upstream Alto's viem-based hashing: every
// output is recomputed offline from the fixture and compared exactly. 0.8
// hashes need an eth_call today, so the e2e test covers them.

type FixtureEntry = {
    id: string
    entryPointVersion: "0.6" | "0.7" | "0.8"
    entryPoint: Address
    chainId: number
    userOp: Record<string, unknown>
    senderCode: Hex | null
    expected: {
        userOpHash: Hex
        packedUserOp: Record<string, Hex> | null
        pvgEncoding: Hex
    }
    expectedChanges: { kind: "accepted" | "regression" }[]
}

const fixture: { entries: FixtureEntry[] } = JSON.parse(
    readFileSync(
        new URL("./__fixtures__/userOpHashing.json", import.meta.url),
        "utf8"
    )
)

const toCases = (versions: FixtureEntry["entryPointVersion"][]) =>
    fixture.entries
        .filter((entry) => versions.includes(entry.entryPointVersion))
        .map((entry) => ({ id: entry.id, entry }))

// 0.6 and 0.7 hashing must never touch the client.
const throwingClient = new Proxy(
    {},
    {
        get: (_target, property) => {
            throw new Error(`publicClient.${String(property)} was accessed`)
        }
    }
) as PublicClient

describe("userOp hashing fixture", () => {
    test.each(toCases(["0.6", "0.7"]))(
        "$id: hash matches today's code",
        async ({ entry }) => {
            const userOpHash = await getUserOpHash({
                userOp: userOperationSchema.parse(entry.userOp),
                entryPointAddress: entry.entryPoint,
                chainId: entry.chainId,
                publicClient: throwingClient
            })

            expect(userOpHash).toBe(entry.expected.userOpHash)
        }
    )

    test.each(toCases(["0.7", "0.8"]))(
        "$id: packed userOp matches today's code",
        ({ entry }) => {
            const userOp = userOperationSchema.parse(
                entry.userOp
            ) as UserOperation07

            expect(deepHexlify(toPackedUserOp(userOp))).toEqual(
                entry.expected.packedUserOp
            )
        }
    )

    test.each(toCases(["0.6", "0.7", "0.8"]))(
        "$id: preVerificationGas encoding matches today's code",
        ({ entry }) => {
            const userOp = userOperationSchema.parse(entry.userOp)

            expect(toHex(encodeUserOp(userOp))).toBe(entry.expected.pvgEncoding)
        }
    )

    // Fails in PR 2 if packing starts emitting the 2-byte 0x7702 form that the
    // unpack helper cannot read.
    test.each(toCases(["0.7", "0.8"]))(
        "$id: packed userOp unpacks back to the same fields",
        ({ entry }) => {
            const userOp = userOperationSchema.parse(
                entry.userOp
            ) as UserOperation07
            const packed = toPackedUserOp(userOp)

            expect(() => toUnpackedUserOp(packed)).not.toThrow()
            expect(
                deepHexlify(toPackedUserOp(toUnpackedUserOp(packed)))
            ).toEqual(deepHexlify(packed))
        }
    )

    test.todo(
        "0.8 hashes are checked offline once PR 2 makes hashing local (upstream #604)"
    )

    test("fixture covers every version and marks the expected changes", () => {
        const versions = new Set(
            fixture.entries.map((entry) => entry.entryPointVersion)
        )
        expect([...versions].sort()).toEqual(["0.6", "0.7", "0.8"])

        const ids = fixture.entries.map((entry) => entry.id)
        expect(new Set(ids).size).toBe(ids.length)
        expect([...ids].sort()).toEqual([
            "v06-7702-auth",
            "v06-factory",
            "v06-max-gas",
            "v06-paymaster",
            "v06-plain",
            "v07-7702-auth",
            "v07-factory",
            "v07-max-gas",
            "v07-paymaster",
            "v07-plain",
            "v08-7702-short-data-auth",
            "v08-7702-short-no-auth-delegated",
            "v08-7702-short-no-data-auth",
            "v08-factory",
            "v08-max-gas",
            "v08-paymaster",
            "v08-plain"
        ])

        expect(
            fixture.entries
                .filter((entry) => entry.expectedChanges.length > 0)
                .map((entry) => entry.id)
                .sort()
        ).toEqual([
            "v08-7702-short-no-auth-delegated",
            "v08-7702-short-no-data-auth"
        ])

        const regressions = fixture.entries.flatMap((entry) =>
            entry.expectedChanges
                .filter((change) => change.kind === "regression")
                .map(() => entry.id)
        )
        expect(regressions).toEqual(["v08-7702-short-no-auth-delegated"])
    })

    test("short 0x7702 factory survives parsing", () => {
        const entry = fixture.entries.find(
            (candidate) => candidate.id === "v08-7702-short-no-data-auth"
        )
        if (!entry) {
            throw new Error("fixture entry v08-7702-short-no-data-auth missing")
        }

        const userOp = userOperationSchema.parse(
            entry.userOp
        ) as UserOperation07
        expect(userOp.factory).toBe("0x7702")
    })

    test("delegated sender fixture has no authorization and delegated code", () => {
        const entry = fixture.entries.find(
            (candidate) => candidate.id === "v08-7702-short-no-auth-delegated"
        )
        if (!entry) {
            throw new Error(
                "fixture entry v08-7702-short-no-auth-delegated missing"
            )
        }

        const userOp = userOperationSchema.parse(
            entry.userOp
        ) as UserOperation07
        expect(
            (userOp as { eip7702Auth?: unknown }).eip7702Auth ?? undefined
        ).toBeUndefined()
        expect(entry.senderCode?.startsWith("0xef0100")).toBe(true)
    })
})
