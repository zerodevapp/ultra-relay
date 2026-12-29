import {
    Counter,
    Gauge,
    Histogram,
    type Registry,
    collectDefaultMetrics
} from "prom-client"
import { getAwaitingSocketCounts } from "./fetchDispatcherStats"

export type Metrics = ReturnType<typeof createMetrics>

export function createMetrics(registry: Registry, register = true) {
    // Skip default metrics collection in development mode or when running in Bun
    // to avoid compatibility issues
    const isBun = typeof (globalThis as any).Bun !== "undefined"

    if (!isBun) {
        collectDefaultMetrics({ register: registry })
    }

    const registers = register ? [registry] : []

    const httpRequests = new Counter({
        name: "ultra_relay_requests_total",
        help: "Total number of requests",
        labelNames: [
            "route",
            "rpc_method",
            "rpc_status",
            "code",
            "method"
        ] as const,
        registers
    })

    const httpRequestsDuration = new Histogram({
        name: "ultra_relay_requests_duration_seconds",
        help: "Duration of requests in seconds",
        labelNames: [
            "route",
            "rpc_method",
            "rpc_status",
            "code",
            "method",
            "api_version"
        ] as const,
        registers
    })

    const userOperationsInMempool = new Gauge({
        name: "ultra_relay_user_operations_in_mempool_count",
        help: "Number of user operations in mempool",
        labelNames: ["status"] as const,
        registers
    })

    const walletsAvailable = new Gauge({
        name: "ultra_relay_executor_wallets_available_count",
        help: "Number of available executor wallets used to bundle",
        labelNames: [] as const,
        registers
    })

    const walletsTotal = new Gauge({
        name: "ultra_relay_executor_wallets_total_count",
        help: "Number of total executor wallets used to bundle",
        labelNames: [] as const,
        registers
    })

    const userOperationsOnChain = new Counter({
        name: "ultra_relay_user_operations_on_chain_total",
        help: "Number of user operations on-chain by status",
        labelNames: ["status"] as const,
        registers
    })

    const userOperationsSubmitted = new Counter({
        name: "ultra_relay_user_operations_submitted_total",
        help: "Number of user operations bundles submitted on-chain",
        labelNames: ["status"] as const,
        registers
    })

    const bundlesIncluded = new Counter({
        name: "ultra_relay_bundles_included_total",
        help: "Number of user operations bundles included on-chain",
        labelNames: [] as const,
        registers
    })

    const bundlesSubmitted = new Counter({
        name: "ultra_relay_bundles_submitted_total",
        help: "Number of user operations bundles submitted on-chain",
        labelNames: ["status"] as const,
        registers
    })
    // Added once per transaction. Never label this with a hash: each value
    // becomes a series held until the process restarts (ZER-1509). Costs of
    // single transactions are in the "bundle transaction cost" log line.
    const transactionCosts = new Counter({
        name: "ultra_relay_transaction_costs_eth_total",
        help: "Total cost of mined bundle transactions, in the chain's native token (gas_used * effective_gas_price + L1 fee)",
        labelNames: ["executor_wallet", "status"] as const,
        registers
    })

    const userOperationsReceived = new Counter({
        name: "ultra_relay_user_operations_received_total",
        help: "Number of user operations received",
        labelNames: ["status", "type"] as const,
        registers
    })

    const syncUserOperations = new Counter({
        name: "ultra_relay_sync_user_operations_total",
        help: "zd_sendUserOperationSync requests by how they ended",
        labelNames: ["outcome"] as const,
        registers
    })

    const userOperationsValidationSuccess = new Counter({
        name: "ultra_relay_user_operations_validation_success_total",
        help: "Number of user operations successfully validated",
        labelNames: [] as const,
        registers
    })

    const userOperationsValidationFailure = new Counter({
        name: "ultra_relay_user_operations_validation_failure_total",
        help: "Number of user operations failed to validate",
        labelNames: [] as const,
        registers
    })

    const userOperationInclusionDuration = new Histogram({
        name: "ultra_relay_user_operation_inclusion_duration_seconds",
        help: "Duration of user operation inclusion from first submission to inclusion on-chain",
        labelNames: [] as const,
        registers,
        buckets: [
            0.5, 1, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 25, 30, 40, 50, 60, 120,
            180, 240, 300, 600, 900, 1200
        ]
    })

    const verificationGasLimitEstimationTime = new Histogram({
        name: "ultra_relay_verification_gas_limit_estimation_time_seconds",
        help: "Total duration of verification gas limit estimation",
        labelNames: [] as const,
        registers,
        buckets: [0.1, 0.2, 0.3, 0.5, 1, 1.5, 2, 2.5, 3, 4, 5]
    })

    const verificationGasLimitEstimationCount = new Histogram({
        name: "ultra_relay_verification_gas_limit_estimation_count",
        help: "Number of verification gas limit estimation calls",
        labelNames: [] as const,
        registers,
        buckets: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    })

    const replacedTransactions = new Counter({
        name: "ultra_relay_replaced_transactions_total",
        help: "Number of replaced transactions",
        labelNames: ["reason", "status"] as const,
        registers
    })

    const userOperationsResubmitted = new Counter({
        name: "ultra_relay_user_operations_resubmitted_total",
        help: "Number of user operations resubmitted",
        labelNames: ["reason"] as const,
        registers
    })

    // Mirrors upstream alto_user_operations_dropped_total (#617); the label is
    // normalized because our reasons carry revert data (see ADR 0006).
    const userOperationsDropped = new Counter({
        name: "ultra_relay_user_operations_dropped_total",
        help: "Number of user operations dropped from mempool",
        labelNames: ["reason"] as const,
        registers
    })

    const userOperationsSubmissionAttempts = new Histogram({
        name: "ultra_relay_user_operations_attempts_before_inclusion",
        help: "Number of submission attempts needed before a user operation was included on-chain",
        labelNames: [] as const,
        registers
    })

    const utilityWalletBalance = new Gauge({
        name: "ultra_relay_utility_wallet_balance",
        help: "Balance of the utility wallet",
        labelNames: [] as const,
        registers
    })

    const utilityWalletInsufficientBalance = new Gauge({
        name: "ultra_relay_utility_wallet_insufficient_balance",
        help: "Indicates if utility wallet has insufficient balance (0=OK, 1=insufficient)",
        labelNames: [] as const,
        registers
    })

    const executorWalletsBalances = new Gauge({
        name: "ultra_relay_executor_wallet_balance",
        help: "Balance of the executor wallet",
        labelNames: ["wallet"] as const,
        registers
    })

    const executorWalletsMinBalance = new Gauge({
        name: "ultra_relay_executor_wallets_min_balance",
        help: "Minimum balance of the executor wallets",
        labelNames: [] as const,
        registers
    })

    const executorWalletsQuarantined = new Gauge({
        name: "ultra_relay_executor_wallets_quarantined",
        help: "Number of executor wallets held out of the pool pending stuck-nonce confirmation",
        labelNames: [] as const,
        registers
    })

    const emittedOpEvents = new Counter({
        name: "ultra_relay_emitted_user_operation_events",
        help: "Total number of emitted UserOperation status events",
        labelNames: ["event_type", "status"] as const,
        registers
    })

    const walletsProcessingTime = new Histogram({
        name: "ultra_relay_executor_wallets_processing_duration_seconds",
        help: "Time spent processing user operations by executor wallets",
        labelNames: [] as const,
        registers
    })

    const secondValidationFailed = new Counter({
        name: "ultra_relay_second_validation_failed",
        help: "Number of times alto's second estimation failed during eth_estimateUserOperationGas and we returned 2x gas limits",
        labelNames: [] as const,
        registers
    })

    const fetchRequestsAwaitingSocket = new Gauge({
        name: "ultra_relay_fetch_requests_awaiting_socket",
        help: "Requests dispatched to the fetch connection pool but not yet written to a socket (queued for a free connection or waiting on DNS/TLS connection setup)",
        labelNames: ["origin"] as const,
        registers,
        collect() {
            // drop label sets for origins evicted from the stats map —
            // without this, their last-set value is exported forever
            this.reset()
            for (const [origin, count] of getAwaitingSocketCounts()) {
                this.set({ origin }, count)
            }
        }
    })

    return {
        httpRequests,
        httpRequestsDuration,
        userOperationsInMempool,
        walletsAvailable,
        walletsTotal,
        userOperationsOnChain,
        userOperationsSubmitted,
        bundlesIncluded,
        bundlesSubmitted,
        transactionCosts,
        userOperationsReceived,
        syncUserOperations,
        userOperationsValidationSuccess,
        userOperationsValidationFailure,
        userOperationInclusionDuration,
        verificationGasLimitEstimationTime,
        verificationGasLimitEstimationCount,
        replacedTransactions,
        userOperationsResubmitted,
        userOperationsDropped,
        utilityWalletBalance,
        utilityWalletInsufficientBalance,
        executorWalletsBalances,
        executorWalletsMinBalance,
        executorWalletsQuarantined,
        emittedOpEvents,
        walletsProcessingTime,
        fetchRequestsAwaitingSocket,
        userOperationsSubmissionAttempts,
        secondValidationFailed
    }
}
