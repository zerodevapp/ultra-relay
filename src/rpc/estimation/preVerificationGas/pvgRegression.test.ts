import type { GasPriceManager } from "@alto/handlers"
import type { UserOperation } from "@alto/types"
import { type Address, type Hex, concat, pad, toHex } from "viem"
import { describe, expect, test, vi } from "vitest"
import type { AltoConfig } from "../../../createConfig"
import {
    getBasePvgComponent,
    getDynamicPvgComponent,
    getL2PvgComponent
} from "./index"

// The calculator reaches utils/logger, which builds a Logtail transport at
// module load when BETTER_STACK_TOKEN is set.
vi.hoisted(() => {
    process.env.BETTER_STACK_TOKEN = ""
})

// Regression net: a change to any snapshot is a change to what users are
// charged. Snapshots at the default gas settings were recorded on, or checked
// against, the code from before the settings became flags. The override cases
// were recorded after, because that code did not read the settings. The two
// calldata floor cases with gas limit multipliers follow ADR 0009 instead.

const config = {
    supportsEip7976: false,
    supportsEip2780: false,
    supportsEip8037: false,
    transactionGasStipend: 21000n,
    calldataZeroByteGas: 4n,
    calldataNonZeroByteGas: 16n,
    eip7623FloorPerTokenGas: 10n,
    eip7623TokensPerNonzeroByte: 4n,
    eip7976FloorPerTokenGas: 16n,
    eip7976FloorPerByteGas: 64n,
    v6CallGasLimitMultiplier: 100n,
    v6VerificationGasLimitMultiplier: 100n,
    v7CallGasLimitMultiplier: 100n,
    v7PaymasterPostOpGasLimitMultiplier: 120n
} as unknown as AltoConfig

const address: Address = "0x1111111111111111111111111111111111111111"
const paymaster: Address = "0x2222222222222222222222222222222222222222"
const entryPoint: Address = "0x0000000071727De22E5E9d8BAf0edAc6f37da032"
const word = pad("0xabcdef", { size: 32 })
const signature = pad("0x1b", { size: 65 })
const eip7702Auth = {
    address,
    chainId: 1,
    nonce: 0,
    r: word,
    s: word,
    yParity: 0
}
const callData: Hex = concat(["0xb61d27f6", word, word, word])
const executeUserOpCallData: Hex = concat(["0x8dd7712f", word, word, word])

const gasFields = {
    sender: address,
    nonce: 1n,
    callData,
    callGasLimit: 200_000n,
    verificationGasLimit: 150_000n,
    preVerificationGas: 50_000n,
    maxFeePerGas: 1_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    signature
}

const userOp06 = {
    ...gasFields,
    initCode: "0x",
    paymasterAndData: "0x"
} as UserOperation

const userOp07 = {
    ...gasFields,
    factory: null,
    factoryData: null,
    paymaster: null,
    paymasterVerificationGasLimit: null,
    paymasterPostOpGasLimit: null,
    paymasterData: null
} as UserOperation

const userOp08 = {
    ...userOp07,
    factory: "0x7702",
    factoryData: word
} as UserOperation

const userOp09 = {
    ...userOp07,
    paymasterSignature: null
} as UserOperation

const paymasterFields = {
    paymaster,
    paymasterVerificationGasLimit: 100_000n,
    paymasterPostOpGasLimit: 60_000n,
    paymasterData: word
}

const versions = [
    {
        version: "0.6",
        userOp: userOp06,
        withPaymaster: {
            ...userOp06,
            paymasterAndData: concat([paymaster, word])
        }
    },
    {
        version: "0.7",
        userOp: userOp07,
        withPaymaster: { ...userOp07, ...paymasterFields }
    },
    {
        version: "0.8",
        userOp: userOp08,
        withPaymaster: { ...userOp08, ...paymasterFields }
    },
    {
        version: "0.9",
        userOp: userOp09,
        withPaymaster: {
            ...userOp09,
            ...paymasterFields,
            paymasterSignature: signature
        }
    }
]

const quoteWith = async (userOp: UserOperation, altoConfig: AltoConfig) =>
    getBasePvgComponent({
        userOp,
        config: altoConfig,
        dynamicPvgComponent: await getDynamicPvgComponent({
            userOp,
            entryPoint,
            config: altoConfig
        })
    })

const quote = async (
    userOp: UserOperation,
    altoConfig: AltoConfig = config
) => ({
    standard: await quoteWith(userOp, {
        ...altoConfig,
        supportsEip7623: false
    }),
    eip7623: await quoteWith(userOp, { ...altoConfig, supportsEip7623: true })
})

// 20,000 zero bytes of callData and almost no execution gas, so the EIP-7623
// calldata floor sets the quote.
const calldataHeavyUserOp = {
    ...userOp07,
    callData: toHex(new Uint8Array(20_000)),
    callGasLimit: 10_000n,
    verificationGasLimit: 10_000n
} as UserOperation

// A different value on each multiplier, so that reading the wrong one changes
// the quote.
const multiplierConfig = {
    ...config,
    v6CallGasLimitMultiplier: 110n,
    v6VerificationGasLimitMultiplier: 120n,
    v7CallGasLimitMultiplier: 130n,
    v7PaymasterPostOpGasLimitMultiplier: 140n
} as AltoConfig

// The deducted gas only shows in the quote when the calldata floor wins.
const calldataHeavyFields = {
    callData: toHex(new Uint8Array(20_000)),
    callGasLimit: 30_000n,
    verificationGasLimit: 20_000n
}

const gasPriceManager = {
    getBaseFee: async () => 1_000_000_000n,
    getMaxBaseFeePerGas: async () => 1_000_000_000n,
    getHighestMaxFeePerGas: async () => 3_000_000_000n,
    getHighestMaxPriorityFeePerGas: async () => 1_000_000_000n,
    optimismManager: {
        getMinL1Fee: async () => 50_000_000_000_000n
    },
    mantleManager: {
        getMinMantleOracleValues: async () => ({
            minTokenRatio: 3_000n,
            minScalar: 10_000n,
            minRollupDataGasAndOverhead: 2_000n,
            minL1GasPrice: 1_000_000_000n
        })
    },
    abstractManager: {
        getMinPubdataPrice: async () => 20_000_000_000n
    }
} as unknown as GasPriceManager

describe("getBasePvgComponent", () => {
    test("every EntryPoint shape", async () => {
        const results = Object.fromEntries(
            await Promise.all(
                versions.flatMap(({ version, userOp, withPaymaster }) =>
                    Object.entries({
                        plain: userOp,
                        eip7702Auth: { ...userOp, eip7702Auth },
                        paymaster: withPaymaster,
                        executeUserOp: {
                            ...userOp,
                            callData: executeUserOpCallData
                        }
                    }).map(async ([name, op]) => [
                        `${version} ${name}`,
                        await quote(op as UserOperation)
                    ])
                )
            )
        )

        expect(results).toMatchInlineSnapshot(`
          {
            "0.6 eip7702Auth": {
              "eip7623": 91976n,
              "standard": 91976n,
            },
            "0.6 executeUserOp": {
              "eip7623": 68763n,
              "standard": 68763n,
            },
            "0.6 paymaster": {
              "eip7623": 68608n,
              "standard": 68608n,
            },
            "0.6 plain": {
              "eip7623": 66976n,
              "standard": 66976n,
            },
            "0.7 eip7702Auth": {
              "eip7623": 90484n,
              "standard": 90484n,
            },
            "0.7 executeUserOp": {
              "eip7623": 67230n,
              "standard": 67230n,
            },
            "0.7 paymaster": {
              "eip7623": 66900n,
              "standard": 66900n,
            },
            "0.7 plain": {
              "eip7623": 65484n,
              "standard": 65484n,
            },
            "0.8 eip7702Auth": {
              "eip7623": 90824n,
              "standard": 90824n,
            },
            "0.8 executeUserOp": {
              "eip7623": 67586n,
              "standard": 67586n,
            },
            "0.8 paymaster": {
              "eip7623": 67228n,
              "standard": 67228n,
            },
            "0.8 plain": {
              "eip7623": 65824n,
              "standard": 65824n,
            },
            "0.9 eip7702Auth": {
              "eip7623": 90484n,
              "standard": 90484n,
            },
            "0.9 executeUserOp": {
              "eip7623": 67230n,
              "standard": 67230n,
            },
            "0.9 paymaster": {
              "eip7623": 67276n,
              "standard": 67276n,
            },
            "0.9 plain": {
              "eip7623": 65484n,
              "standard": 65484n,
            },
          }
        `)
    })

    test("calldata floor sets the quote", async () => {
        expect(await quote(calldataHeavyUserOp)).toMatchInlineSnapshot(`
          {
            "eip7623": 231260n,
            "standard": 150554n,
          }
        `)
    })

    test("calldata floor deducts nothing from a 0.6 userOp", async () => {
        expect(
            await quote(
                { ...userOp06, ...calldataHeavyFields } as UserOperation,
                multiplierConfig
            )
        ).toMatchInlineSnapshot(`
          {
            "eip7623": 235930n,
            "standard": 152022n,
          }
        `)
    })

    test("calldata floor deducts 10% of the call gas limit of a 0.7 userOp", async () => {
        expect(
            await quote(
                {
                    ...userOp07,
                    ...paymasterFields,
                    ...calldataHeavyFields
                } as UserOperation,
                multiplierConfig
            )
        ).toMatchInlineSnapshot(`
          {
            "eip7623": 233433n,
            "standard": 151946n,
          }
        `)
    })

    test("authorization and paymaster together", async () => {
        expect(
            await quote({
                ...userOp07,
                ...paymasterFields,
                eip7702Auth
            } as UserOperation)
        ).toMatchInlineSnapshot(`
          {
            "eip7623": 91900n,
            "standard": 91900n,
          }
        `)
    })

    // Upstream #669 prices ordinary calldata from the tokens-per-byte setting.
    // calldataNonZeroByteGas is stored but read nowhere.
    test("tokens per non-zero byte changes the quote", async () => {
        const result = await quote(userOp07, {
            ...config,
            eip7623TokensPerNonzeroByte: 3n
        })

        expect(result).not.toEqual(await quote(userOp07))
        expect(result).toMatchInlineSnapshot(`
          {
            "eip7623": 64664n,
            "standard": 64664n,
          }
        `)
    })

    test("transaction gas stipend changes the quote", async () => {
        const result = await quote(userOp07, {
            ...config,
            transactionGasStipend: 12_000n
        })

        expect(result).not.toEqual(await quote(userOp07))
        expect(result).toMatchInlineSnapshot(`
          {
            "eip7623": 56484n,
            "standard": 56484n,
          }
        `)
    })

    test("zero byte gas changes the quote", async () => {
        const result = await quote(userOp07, {
            ...config,
            calldataZeroByteGas: 5n
        })

        expect(result).not.toEqual(await quote(userOp07))
        expect(result).toMatchInlineSnapshot(`
          {
            "eip7623": 66771n,
            "standard": 66771n,
          }
        `)
    })

    test("floor per token gas changes a calldata floor quote", async () => {
        const result = await quote(calldataHeavyUserOp, {
            ...config,
            eip7623FloorPerTokenGas: 12n
        })

        expect(result).not.toEqual(await quote(calldataHeavyUserOp))
        expect(result).toMatchInlineSnapshot(`
          {
            "eip7623": 273512n,
            "standard": 150554n,
          }
        `)
    })
})

describe("getL2PvgComponent", () => {
    test("every stubbed chain type, when validating", async () => {
        const results: Record<string, bigint> = {}

        for (const chainType of [
            "op-stack",
            "mantle",
            "etherlink",
            "abstract"
        ]) {
            for (const [name, userOp] of Object.entries({
                plain: userOp07,
                eip7702Auth: { ...userOp07, eip7702Auth } as UserOperation
            })) {
                results[`${chainType} ${name}`] = await getL2PvgComponent({
                    config: {
                        ...config,
                        chainType,
                        publicClient: { chain: { id: 10 } }
                    } as unknown as AltoConfig,
                    userOp,
                    entryPoint,
                    gasPriceManager,
                    validate: true
                })
            }
        }

        expect(results).toMatchInlineSnapshot(`
          {
            "abstract eip7702Auth": 733588n,
            "abstract plain": 558588n,
            "etherlink eip7702Auth": 1389333n,
            "etherlink plain": 1389333n,
            "mantle eip7702Auth": 20000n,
            "mantle plain": 20000n,
            "op-stack eip7702Auth": 25000n,
            "op-stack plain": 25000n,
          }
        `)
    })
})
