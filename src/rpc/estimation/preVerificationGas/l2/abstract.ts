// diverges from upstream #779: upstream has no Abstract support, see ADR 0009

import type { GasPriceManager } from "@alto/handlers"
import type { Address, UserOperation } from "@alto/types"
import { ceilDiv } from "@alto/utils"
import {
    type Chain,
    type PublicClient,
    type Transport,
    maxUint64,
    maxUint256,
    serializeTransaction
} from "viem"
import type { AltoConfig } from "../../../../createConfig"
import { encodeHandleOpsCalldata } from "../../../../executor/utils"
import { getBasePvgComponent, getDynamicPvgComponent } from "../base"

export async function calcAbstractPvg(
    publicClient: PublicClient<Transport, Chain | undefined>,
    op: UserOperation,
    entryPoint: Address,
    gasPriceManager: GasPriceManager,
    validate: boolean,
    config: AltoConfig
) {
    // zkSync-based Abstract chain constants (from original implementation)
    const OFFCHAIN_FIXED_GAS = 10_000n // TX_OVERHEAD_GAS
    const MEMORY_GAS_PER_BYTE = 10n // TX_MEMORY_OVERHEAD_GAS
    const INTERPRETER_FACTOR = { num: 8n, den: 1n } // 8x interpreter premium

    // Serialize the handleOps transaction (equivalent to original getHandleOpsCallData)
    const data = encodeHandleOpsCalldata({
        userOps: [op],
        beneficiary: entryPoint
    })

    const serializedTx = serializeTransaction(
        {
            to: entryPoint,
            chainId: publicClient.chain?.id ?? 10,
            gasLimit: maxUint64,
            maxFeePerGas: maxUint256,
            data
        },
        {
            r: "0x123451234512345123451234512345123451234512345123451234512345",
            s: "0x123451234512345123451234512345123451234512345123451234512345",
            yParity: 1
        }
    )

    // Calculate bytes copied into bootloader memory
    const bytes = BigInt((serializedTx.length - 2) / 2)

    // Get L1 pubdata price (wei per byte)
    let l1PriceWei: bigint
    if (validate) {
        // Use cached minimum for validation
        l1PriceWei = await gasPriceManager.abstractManager.getMinPubdataPrice()
    } else {
        // Fetch current pubdata price from zkSync RPC
        const feeParams: any = await (publicClient.request as any)({
            method: "zks_getFeeParams"
        })
        l1PriceWei = BigInt(feeParams.V2.l1_pubdata_price)
        gasPriceManager.abstractManager.savePubdataPrice(l1PriceWei)
    }

    // Calculate pubdata gas component
    const baseFee = await gasPriceManager.getBaseFee()
    const gasPerPub = ceilDiv(l1PriceWei, baseFee)
    const pubdataGas = bytes * gasPerPub

    // Calculate bootloader memory copy cost
    const memoryGas = bytes * MEMORY_GAS_PER_BYTE

    // Calculate base execution gas (staticFee in original implementation).
    // The calldata floor and every Glamsterdam flag are off: Abstract does not
    // price gas like Ethereum, and the formula below multiplies this by eight.
    const staticFeeConfig = {
        ...config,
        supportsEip7623: false,
        supportsEip7976: false,
        supportsEip2780: false,
        supportsEip8037: false
    }
    const staticFee = getBasePvgComponent({
        userOp: op,
        config: staticFeeConfig,
        dynamicPvgComponent: await getDynamicPvgComponent({
            userOp: op,
            entryPoint,
            config: staticFeeConfig
        })
    })

    // Calculate interpreter premium (execution overhead for zkSync VM)
    const computeGas = staticFee + memoryGas
    const extraInterpreter =
        (computeGas * (INTERPRETER_FACTOR.num - INTERPRETER_FACTOR.den)) /
        INTERPRETER_FACTOR.den

    // Return ONLY L2-specific components (staticFee is added separately in new structure)
    return memoryGas + OFFCHAIN_FIXED_GAS + pubdataGas + extraInterpreter
}
