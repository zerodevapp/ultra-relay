// diverges from upstream #616: a price difference, not only layout. We price
// the dummy-filled userOp, while upstream's shared estimate passes
// removeZeros: false, see ADR 0009

// diverges from upstream #634 and #637: validation uses the current L2 base
// fee, not the minimum, and allows no 5% tolerance, see ADR 0009

import type { GasPriceManager } from "@alto/handlers"
import { type Address, ArbitrumL1FeeAbi, type UserOperation } from "@alto/types"
import {
    type Chain,
    type PublicClient,
    type Transport,
    getContract
} from "viem"
import { getSerializedHandleOpsTx } from "../serializedHandleOpsTx"

export async function calcArbitrumPvg(
    publicClient: PublicClient<Transport, Chain | undefined>,
    op: UserOperation,
    entryPoint: Address,
    gasPriceManager: GasPriceManager,
    validate: boolean
) {
    const precompileAddress = "0x00000000000000000000000000000000000000C8"

    const serializedTx = getSerializedHandleOpsTx({
        userOps: [op],
        entryPoint,
        chainId: publicClient.chain?.id ?? 10
    })

    const arbGasPriceOracle = getContract({
        abi: ArbitrumL1FeeAbi,
        address: precompileAddress,
        client: {
            public: publicClient
        }
    })

    const { result } = await arbGasPriceOracle.simulate.gasEstimateL1Component([
        entryPoint,
        false,
        serializedTx
    ])

    let [gasForL1, l2BaseFee, l1BaseFeeEstimate] = result

    const arbitrumManager = gasPriceManager.arbitrumManager

    arbitrumManager.saveL1BaseFee(l1BaseFeeEstimate)
    arbitrumManager.saveL2BaseFee(l2BaseFee)

    if (validate) {
        const [maxL1Fee, minL1Fee, maxL2Fee] = await Promise.all([
            l1BaseFeeEstimate || arbitrumManager.getMaxL1BaseFee(),
            arbitrumManager.getMinL1BaseFee(),
            arbitrumManager.getMaxL2BaseFee()
        ])

        gasForL1 = (gasForL1 * l2BaseFee * minL1Fee) / (maxL1Fee * maxL2Fee)
    }

    return gasForL1
}
