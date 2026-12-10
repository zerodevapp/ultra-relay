export type RpcCacheClass =
    | "immutable"
    | "probe"
    | "head"
    | "fee"
    | "inflight"
    | "never"

const isLatest = (tag: unknown): boolean =>
    tag === undefined || tag === "latest"

const hasPendingTag = (params: unknown): boolean =>
    Array.isArray(params) && params.includes("pending")

/**
 * Decides how one upstream read may be shared.
 *
 * - immutable: the answer never changes.
 * - probe: reach the upstream to advance the head used by the cache.
 * - head: the answer is valid until the chain head advances.
 * - fee: the node's tip suggestion, reused for a fixed time across blocks. In
 *   production it differed from the previous answer in 0.8% of reuses at 1 s.
 * - inflight: concurrent identical calls share one upstream call; nothing is stored.
 * - never: every caller reaches the upstream.
 *
 * Anything not listed is `never`, so a write or an unknown method is never shared.
 * eth_call is `never`: in production, identical calls in one process returned
 * different results 35% of the time and under 18% repeated at all.
 */
export function classifyRpcRead({
    method,
    params
}: {
    method: string
    params?: unknown
}): RpcCacheClass {
    if (hasPendingTag(params)) {
        return "never"
    }
    const args = Array.isArray(params) ? params : []

    switch (method) {
        case "eth_chainId":
        case "net_version":
            return "immutable"

        case "eth_blockNumber":
            return "probe"

        case "eth_gasPrice":
        case "eth_blobBaseFee":
            return "head"

        case "eth_maxPriorityFeePerGas":
            return "fee"

        case "eth_getBlockByNumber":
            return args[0] === "latest" ? "probe" : "inflight"

        case "eth_feeHistory":
            return args[1] === "latest" ? "head" : "inflight"

        case "eth_getCode":
        case "eth_getStorageAt":
            return isLatest(args[method === "eth_getCode" ? 1 : 2])
                ? "head"
                : "inflight"

        case "eth_getBalance":
        case "eth_getBlockByHash":
            return "inflight"

        case "eth_getLogs": {
            const [filter] = args
            return filter?.fromBlock === "pending" ||
                filter?.toBlock === "pending"
                ? "never"
                : "inflight"
        }

        default:
            return "never"
    }
}
