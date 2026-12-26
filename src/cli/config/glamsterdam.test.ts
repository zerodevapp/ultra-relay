import {
    entryPoint07Address,
    entryPoint09Address
} from "viem/account-abstraction"
import { describe, expect, it, vi } from "vitest"
import type { Options } from "yargs"
import { entryPoint09CodeOverrideIssue, optionArgsSchema } from "./bundler"
import * as cliOptions from "./options"

// options.ts imports ../handler, which reaches the CLI entry point and runs
// yargs at import time. Cut that chain; these tests only need the option specs.
vi.mock("../handler", () => ({ bundlerHandler: vi.fn() }))

// Anvil's first public test key.
const anvilKey =
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"

// What yargs hands to the schema when the operator sets only the required
// options: the default of every option group.
const optionDefaults = Object.fromEntries(
    Object.entries(cliOptions)
        .filter(([name]) => name.endsWith("Options"))
        .flatMap(([, group]) =>
            Object.entries(group as Record<string, Options>)
        )
        .map(([name, option]) => [name, option.default])
)

const parse = (args: Record<string, unknown>) =>
    optionArgsSchema.safeParse({
        ...optionDefaults,
        entrypoints: entryPoint07Address,
        "rpc-url": "http://127.0.0.1:8545",
        "executor-private-keys": anvilKey,
        "utility-private-key": anvilKey,
        ...args
    })

const glamsterdamSettings = (args: Record<string, unknown>) => {
    const parsed = parse(args)
    if (!parsed.success) {
        throw parsed.error
    }
    return {
        eip7976: parsed.data["supports-eip7976"],
        eip2780: parsed.data["supports-eip2780"],
        eip8037: parsed.data["supports-eip8037"],
        splitSimulationCalls: parsed.data["split-simulation-calls"],
        fixedGasLimit: parsed.data["fixed-gas-limit-for-estimation"]
    }
}

const switchOff = {
    eip7976: false,
    eip2780: false,
    eip8037: false,
    splitSimulationCalls: false,
    fixedGasLimit: undefined
}

const switchOn = {
    eip7976: true,
    eip2780: true,
    eip8037: true,
    splitSimulationCalls: true,
    fixedGasLimit: 16_777_216n
}

describe("glamsterdam-enabled", () => {
    it("changes nothing when it is off, which is the default", () => {
        expect(glamsterdamSettings({})).toEqual(switchOff)
        expect(glamsterdamSettings({ "glamsterdam-enabled": false })).toEqual(
            switchOff
        )
    })

    it("turns on every Glamsterdam setting and limits simulation gas to 2^24", () => {
        expect(glamsterdamSettings({ "glamsterdam-enabled": true })).toEqual(
            switchOn
        )
    })

    it("keeps the operator's own simulation gas limit", () => {
        expect(
            glamsterdamSettings({
                "glamsterdam-enabled": true,
                "fixed-gas-limit-for-estimation": "16000000"
            })
        ).toEqual({ ...switchOn, fixedGasLimit: 16_000_000n })
    })

    it("keeps the operator's settings when it is off", () => {
        expect(
            glamsterdamSettings({
                "fixed-gas-limit-for-estimation": "100000000",
                "split-simulation-calls": true
            })
        ).toEqual({
            ...switchOff,
            fixedGasLimit: 100_000_000n,
            splitSimulationCalls: true
        })
    })

    it.each([
        ["supports-eip7976", "eip7976"],
        ["supports-eip2780", "eip2780"],
        ["supports-eip8037", "eip8037"]
    ])("%s alone turns on only itself", (flag, setting) => {
        expect(glamsterdamSettings({ [flag]: true })).toEqual({
            ...switchOff,
            [setting]: true
        })
    })

    it.each([false, true])(
        "still refuses EntryPoint 0.9 without code override support (switch=%s)",
        (glamsterdamEnabled) => {
            const parsed = parse({
                "glamsterdam-enabled": glamsterdamEnabled,
                entrypoints: entryPoint09Address,
                "code-override-support": false
            })

            expect(parsed).toMatchObject({
                success: false,
                error: {
                    issues: [
                        {
                            path: ["code-override-support"],
                            message: entryPoint09CodeOverrideIssue({
                                entrypoints: [entryPoint09Address],
                                codeOverrideSupport: false
                            })
                        }
                    ]
                }
            })
        }
    )
})
