import {
    type ApiVersion,
    addressSchema,
    bundlerRequestSchema,
    commaSeperatedAddressPattern,
    hexData32Schema
} from "@alto/types"
import { type Address, type Hex, parseGwei } from "viem"
import { type Account, privateKeyToAccount } from "viem/accounts"
import { z } from "zod"

const logLevel = z.enum(["trace", "debug", "info", "warn", "error", "fatal"])

const rpcMethodNames = bundlerRequestSchema.options.map(
    (s) => s.shape.method._def.value
) as [string, ...string[]]

export const bundlerArgsSchema = z.object({
    entrypoints: z
        .string()
        .regex(commaSeperatedAddressPattern)
        .transform((val) => {
            const addresses = val.split(",")
            const validatedAddresses = addresses.map(
                (address) => addressSchema.parse(address.trim()) // Trimming to handle spaces after commas
            )
            return validatedAddresses
        }),
    "deterministic-deployer-address": addressSchema,
    "safe-mode": z.boolean(),

    "min-entity-stake": z.number().int().min(0),
    "min-entity-unstake-delay": z.number().int().min(0),

    "gas-price-bump": z
        .string()
        .transform((val) => BigInt(val))
        .default("100"),
    "gas-price-expiry": z.number().int().min(0),
    "gas-price-multipliers": z
        .string()
        .transform((value) => value.split(",").map(BigInt))
        .refine(
            (values) => values.length === 3,
            "Must contain 3 comma seperated items in format: slow,standard,fast"
        )
        .transform(([slow, standard, fast]) => ({ slow, standard, fast })),
    "gas-price-refresh-interval": z.number().int().min(0),

    "mempool-max-parallel-ops": z.number().int().min(0).default(10),
    "mempool-max-queued-ops": z.number().int().min(0).default(0),
    "enforce-unique-senders-per-bundle": z.boolean().default(true),
    "max-gas-per-bundle": z
        .string()
        .transform((val) => BigInt(val))
        .default("20000000"),
    "max-bundle-count": z.number().int().optional(),
    "rpc-methods": z
        .string()
        .nullable()
        .transform((val: string | null) => {
            if (val === null) {
                return null
            }

            return val.split(",")
        })
        .refine((values) => {
            if (values === null) {
                return true
            }

            return values.length > 0
        }, "Must contain at least one method if specified")
        .refine(
            (values) => {
                if (values === null) {
                    return true
                }

                return values.every((value: string) =>
                    rpcMethodNames.includes(value)
                )
            },
            `Unknown method specified, available methods: ${rpcMethodNames.join(
                ","
            )}`
        ),
    "enable-instant-bundling-endpoint": z.boolean(),
    "rpc-gas-estimate": z.boolean(),
    "flashblocks-preconfirmation-time": z.number().optional()
})

export const executorArgsSchema = z.object({
    "resubmit-stuck-timeout": z.number().int().min(0).default(15_000),
    "cancel-transaction-timeout": z.number().int().min(1000).default(30_000),
    "refilling-wallets": z.boolean().default(true),
    "refill-helper-contract": addressSchema.optional(),
    "no-profit-bundling": z.boolean(),
    "utility-private-key": hexData32Schema
        .transform((val) => privateKeyToAccount(val) satisfies Account)
        .optional(),
    "utility-wallet-monitor": z.boolean(),
    "utility-wallet-monitor-interval": z.number(),
    "resubmit-multiplier-ceiling": z.string().transform((val) => BigInt(val)),
    "gas-limit-rounding-multiple": z
        .string()
        .transform((val) => BigInt(val))
        .refine(
            (value) => value > 0n,
            "Gas limit rounding multiple must be a positive number"
        )
        .optional()
        .default("4337"),
    "executor-private-keys": z.union([
        z
            .array(hexData32Schema)
            .transform((vals) =>
                vals.map((val) => privateKeyToAccount(val) satisfies Account)
            ),
        z
            .string()
            .regex(/^0x(?:[0-9a-f]{2}){32}(?:,0x(?:[0-9a-f]{2}){32})*$/)
            .transform((val) =>
                val
                    .split(",")
                    .map(
                        (val) =>
                            privateKeyToAccount(val as Hex) satisfies Account
                    )
            )
    ]),
    "max-executors": z.number().int().min(0).optional(),
    "min-executor-balance": z
        .string()
        .transform((val) => BigInt(val))
        .optional(),
    "executor-refill-interval": z.number().int().min(0),
    "executor-gas-multiplier": z.string().transform((val) => BigInt(val)),
    "send-handle-ops-retry-count": z.number().int().default(3),
    "send-transaction-sync": z.boolean().default(false),
    "transaction-underpriced-multiplier": z
        .string()
        .transform((val) => BigInt(val)),
    "bundler-initial-commission": z
        .string()
        .transform((val) => BigInt(val))
        .default("10"),
    "arbitrum-gas-bid-multiplier": z
        .string()
        .transform((val) => BigInt(val))
        .default("5"),
    "arbitrum-priority-fee-per-gas": z
        .string()
        .transform((val) => parseGwei(val))
        .default("0"),
    "arbitrum-skip-network-gas-price": z.boolean().default(false),
    "binary-search-max-retries": z.number().int().min(1).default(3),
    "private-endpoint-submission-attempts": z.number().int().min(0).default(3),
    "max-stuck-attempts-before-rotation": z.number().int().min(1).default(5),
    // Same name and counter as upstream #617, which leaves it unset (no limit)
    // and counts every failure. Default 7 because an uncapped loop drained an
    // executor wallet (ZER-1350, ZER-1010), set just above a full stuck-bundle
    // cycle (1 send + 4 fee bumps + 1 rotation send = 6 attempts with the
    // default max-stuck-attempts-before-rotation of 5) so such a userOp still
    // gets one retry. Infrastructure failures are exempt so an RPC blip cannot
    // drop the queue. See ADR 0006.
    "max-resubmits": z.number().int().min(0).default(7),
    "max-bundling-gas-price": z.preprocess(
        (v) => (v === "" ? undefined : v),
        z
            .string()
            .transform((val) => parseGwei(val))
            .refine((v) => v > 0n, {
                message: "max-bundling-gas-price must be greater than 0 gwei"
            })
            .optional()
    )
})

export const compatibilityArgsSchema = z.object({
    "chain-type": z.enum([
        "default",
        "op-stack",
        "arbitrum",
        "hedera",
        "mantle",
        "abstract",
        "etherlink"
    ]),
    "legacy-transactions": z.boolean(),
    "api-version": z
        .string()
        .regex(/^(v1,v2|v2,v1|v1|v2)$/)
        .optional()
        .default("v1,v2")
        .transform((val) => val.split(",") as ApiVersion[]),
    "default-api-version": z
        .enum(["v1", "v2"])
        .optional()
        .transform((val) => val as ApiVersion),
    "balance-override": z.boolean(),
    "flush-stuck-transactions-during-startup": z.boolean(),
    "is-gas-free-chain": z.boolean(),
    "fixed-gas-limit-for-estimation": z
        .string()
        .transform((val) => BigInt(val))
        .optional(),
    "floor-max-fee-per-gas": z
        .string()
        .transform((val) => parseGwei(val))
        .optional(),
    "floor-max-priority-fee-per-gas": z
        .string()
        .transform((val) => parseGwei(val))
        .optional(),
    "max-priority-fee-per-gas-cap": z
        .string()
        .transform((val) => parseGwei(val))
        .refine((val) => val > 0n, "must be greater than 0")
        .optional(),
    "supports-eip7623": z.boolean().default(false)
})

export const serverArgsSchema = z.object({
    port: z.number().int().min(0),
    timeout: z.number().int().min(0).optional(),
    websocket: z.boolean().default(false),
    "websocket-max-payload-size": z
        .number()
        .int()
        .min(1024)
        .default(1024 * 1024) // 1 mb
})

export const rpcArgsSchema = z.object({
    "rpc-url": z.string().url(),
    "rpc-basic-auth-username": z.string().optional(),
    "rpc-basic-auth-password": z.string().optional(),
    "send-transaction-rpc-url": z.string().url().optional(),
    "block-time": z.number().int().min(0),
    "max-block-wait-count": z.number().int().min(0).optional().default(2),
    "max-block-range": z.number().int().min(0).optional(),
    "block-number-cache-ttl": z.number().int().min(0).optional().default(15000), // Default to 15s
    "block-tag-support": z.boolean().optional().default(true),
    "code-override-support": z.boolean().optional().default(true)
})

export const logArgsSchema = z.object({
    json: z.boolean(),
    "network-name": z.string().optional(),
    "log-level": logLevel,
    "public-client-log-level": logLevel.optional(),
    "wallet-client-log-level": logLevel.optional(),
    "rpc-log-level": logLevel.optional(),
    "mempool-log-level": logLevel.optional(),
    "executor-log-level": logLevel.optional(),
    "reputation-manager-log-level": logLevel.optional(),
    "nonce-queuer-log-level": logLevel.optional(),
    "enable-event-loop-metrics": z.boolean().default(false),
    "event-loop-block-threshold-ms": z.number().int().min(25).default(50)
})

export const debugArgsSchema = z.object({
    "bundle-mode": z.enum(["auto", "manual"]),
    "min-bundle-interval": z.number().int().min(1).default(100),
    "max-bundle-interval": z.number().int().min(1).default(1000),
    "enable-debug-endpoints": z.boolean(),
    "expiration-check": z.boolean(),
    "dangerous-skip-user-operation-validation": z.boolean(),
    "deploy-simulations-contract": z.boolean()
})

export const gasEstimationArgsSchema = z.object({
    "pimlico-simulation-contract": z.preprocess(
        (v) => (v === "" ? undefined : v),
        addressSchema.optional()
    ),
    "entrypoint-simulation-contract-v7": z.preprocess(
        (v) => (v === "" ? undefined : v),
        addressSchema.optional()
    ),
    "entrypoint-simulation-contract-v8": z.preprocess(
        (v) => (v === "" ? undefined : v),
        addressSchema.optional()
    ),
    "entrypoint-simulation-contract-v9": z.preprocess(
        (v) => (v === "" ? undefined : v),
        addressSchema.optional()
    ),
    "binary-search-tolerance-delta": z
        .string()
        .transform((val) => BigInt(val))
        .default("1000"),
    "binary-search-gas-allowance": z
        .string()
        .transform((val) => BigInt(val))
        .default("1000000"),
    "v6-call-gas-limit-multiplier": z.string().transform((val) => BigInt(val)),
    "v6-verification-gas-limit-multiplier": z
        .string()
        .transform((val) => BigInt(val)),
    "v6-pre-verification-gas-limit-multiplier": z
        .string()
        .transform((val) => BigInt(val)),
    "v7-call-gas-limit-multiplier": z.string().transform((val) => BigInt(val)),
    "v7-verification-gas-limit-multiplier": z
        .string()
        .transform((val) => BigInt(val)),
    "v7-paymaster-verification-gas-limit-multiplier": z
        .string()
        .transform((val) => BigInt(val)),
    "v7-paymaster-post-op-gas-limit-multiplier": z
        .string()
        .transform((val) => BigInt(val)),
    "v7-pre-verification-gas-limit-multiplier": z
        .string()
        .transform((val) => BigInt(val)),
    "simulation-call-gas-limit": z.string().transform((val) => BigInt(val)),
    "simulation-verification-gas-limit": z
        .string()
        .transform((val) => BigInt(val)),
    "simulation-paymaster-verification-gas-limit": z
        .string()
        .transform((val) => BigInt(val)),
    "simulation-paymaster-post-op-gas-limit": z
        .string()
        .transform((val) => BigInt(val)),
    "paymaster-gas-limit-multiplier": z
        .string()
        .transform((val) => BigInt(val)),
    "eth-call-sender-address": addressSchema.optional(),
    "split-simulation-calls": z.boolean()
})

export const preVerificationGasArgsSchema = z.object({
    "transaction-gas-stipend": z.string().transform(BigInt).default("21000"),
    "calldata-zero-byte-gas": z.string().transform(BigInt).default("4"),
    "calldata-non-zero-byte-gas": z.string().transform(BigInt).default("16"),
    "eip7623-floor-per-token-gas": z.string().transform(BigInt).default("10"),
    "eip7623-tokens-per-nonzero-byte": z
        .string()
        .transform(BigInt)
        .default("4"),
    "eip7976-floor-per-token-gas": z.string().transform(BigInt).default("16"),
    "eip7976-floor-per-byte-gas": z.string().transform(BigInt).default("64")
})

export const glamsterdamArgsSchema = z.object({
    "glamsterdam-enabled": z.boolean().default(false),
    "supports-eip7976": z.boolean().default(false),
    "supports-eip2780": z.boolean().default(false),
    "supports-eip8037": z.boolean().default(false)
})

export const mempoolArgsSchema = z.object({
    "restoration-queue-timeout": z
        .number()
        .int()
        .min(0)
        .default(30 * 60 * 1000), // Default 30 minutes
    "mempool-max-parallel-ops": z.number().int().min(0).default(10),
    "mempool-max-queued-ops": z.number().int().min(0).default(0),
    "enforce-unique-senders-per-bundle": z.boolean().default(true)
})

export const redisArgsSchema = z.object({
    "enable-horizontal-scaling": z.boolean().default(false),
    "enable-redis-receipt-cache": z.boolean().default(false),
    "redis-key-prefix": z.string().default("alto"),
    "redis-endpoint": z.string().optional(),
    "redis-events-queue-endpoint": z.string().optional(),
    "redis-events-queue-name": z.string().optional()
})

export type IBundlerArgs = z.infer<typeof bundlerArgsSchema>
export type IBundlerArgsInput = z.input<typeof bundlerArgsSchema>

export type ICompatibilityArgs = z.infer<typeof compatibilityArgsSchema>
export type ICompatibilityArgsInput = z.input<typeof compatibilityArgsSchema>

export type IExecutorArgs = z.infer<typeof executorArgsSchema>
export type IExecutorArgsInput = z.input<typeof executorArgsSchema>

export type IServerArgs = z.infer<typeof serverArgsSchema>
export type IServerArgsInput = z.input<typeof serverArgsSchema>

export type IRpcArgs = z.infer<typeof rpcArgsSchema>
export type IRpcArgsInput = z.input<typeof rpcArgsSchema>

export type ILogArgs = z.infer<typeof logArgsSchema>
export type ILogArgsInput = z.input<typeof logArgsSchema>

export type IDebugArgs = z.infer<typeof debugArgsSchema>
export type IDebugArgsInput = z.input<typeof debugArgsSchema>

export type IGasEstimationArgs = z.infer<typeof gasEstimationArgsSchema>
export type IGasEstimationArgsInput = z.input<typeof gasEstimationArgsSchema>

export type IMempoolArgs = z.infer<typeof mempoolArgsSchema>
export type IMempoolArgsInput = z.input<typeof mempoolArgsSchema>

export type IPreVerificationGasArgs = z.infer<
    typeof preVerificationGasArgsSchema
>
export type IPreVerificationGasArgsInput = z.input<
    typeof preVerificationGasArgsSchema
>

export type IGlamsterdamArgs = z.infer<typeof glamsterdamArgsSchema>
export type IGlamsterdamArgsInput = z.input<typeof glamsterdamArgsSchema>

export type IOptions = z.infer<typeof optionArgsSchema>
export type IOptionsInput = z.input<typeof optionArgsSchema>

export type IRedisArgs = z.infer<typeof redisArgsSchema>
export type IRedisArgsInput = z.input<typeof redisArgsSchema>

// diverges from upstream #655: upstream starts and drops every 0.9 userOperation
// in this configuration, see ADR 0008. The real 0.9 EntryPoint's handleOps
// requires msg.sender == tx.origin, and only the code override removes that
// guard from the simulation contract's call.
export function entryPoint09CodeOverrideIssue({
    entrypoints,
    codeOverrideSupport
}: {
    entrypoints: Address[]
    codeOverrideSupport: boolean
}): string | null {
    if (codeOverrideSupport) {
        return null
    }
    const entryPoint09 = entrypoints.find((address) =>
        address.toLowerCase().startsWith("0x433709")
    )
    if (!entryPoint09) {
        return null
    }
    return `entrypoints includes EntryPoint 0.9 (${entryPoint09}), which requires code-override-support: the real 0.9 EntryPoint rejects calls from the simulation contract without it`
}

// EIP-8037: tx gas above 2^24 goes into the state gas reservoir, which
// gasleft() can't see
const GLAMSTERDAM_SIMULATION_GAS_LIMIT = 16_777_216n

export const optionArgsSchema = z
    .object({
        ...bundlerArgsSchema.shape,
        ...compatibilityArgsSchema.shape,
        ...logArgsSchema.shape,
        ...serverArgsSchema.shape,
        ...rpcArgsSchema.shape,
        ...debugArgsSchema.shape,
        ...gasEstimationArgsSchema.shape,
        ...executorArgsSchema.shape,
        ...mempoolArgsSchema.shape,
        ...redisArgsSchema.shape,
        ...preVerificationGasArgsSchema.shape,
        ...glamsterdamArgsSchema.shape
    })
    .superRefine((args, ctx) => {
        const issue = entryPoint09CodeOverrideIssue({
            entrypoints: args.entrypoints,
            codeOverrideSupport: args["code-override-support"]
        })
        if (issue) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["code-override-support"],
                message: issue
            })
        }
    })
    // --glamsterdam-enabled turns on every Glamsterdam EIP alto handles.
    // Each EIP flag can still be set on its own.
    //
    // Simulations default to 2^24 gas so state gas is never paid from the
    // EIP-8037 reservoir. Unsplit, a single call runs simulateHandleOp and the
    // verification binary searches back to back, which can run out of gas
    // under that limit, so each phase gets its own call.
    .transform((args) => {
        const glamsterdamEnabled = args["glamsterdam-enabled"]

        return {
            ...args,
            "supports-eip7976": args["supports-eip7976"] || glamsterdamEnabled,
            "supports-eip2780": args["supports-eip2780"] || glamsterdamEnabled,
            "supports-eip8037": args["supports-eip8037"] || glamsterdamEnabled,
            "fixed-gas-limit-for-estimation":
                args["fixed-gas-limit-for-estimation"] ??
                (glamsterdamEnabled
                    ? GLAMSTERDAM_SIMULATION_GAS_LIMIT
                    : undefined),
            "split-simulation-calls":
                args["split-simulation-calls"] || glamsterdamEnabled
        }
    })
