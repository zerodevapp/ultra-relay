import {
    type Executor,
    type ExecutorManager,
    calculateAA95GasFloor
} from "@alto/executor"
import type { EventManager, GasPriceManager } from "@alto/handlers"
import type {
    InterfaceReputationManager,
    Mempool,
    Monitor
} from "@alto/mempool"
import type { ApiVersion, BundlerRequest } from "@alto/types"
import {
    type Address,
    EntryPointV06Abi,
    EntryPointV07Abi,
    type InterfaceValidator,
    RpcError,
    type UserOperation,
    ValidationErrors
} from "@alto/types"
import type { Logger, Metrics } from "@alto/utils"
import {
    getNonceKeyAndSequence,
    isVersion06,
    isVersion07,
    isVersion09,
    validatePaymasterSignature
} from "@alto/utils"
import { getContract, zeroAddress } from "viem"
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts"
import { recoverAuthorizationAddress } from "viem/utils"
import type { AltoConfig } from "../createConfig"
import type { BundleManager } from "../executor/bundleManager"
import type { MethodHandler } from "./createMethodHandler"
import { registerHandlers } from "./methods"

export class RpcHandler {
    public config: AltoConfig
    public validator: InterfaceValidator
    public mempool: Mempool
    public executor: Executor
    public monitor: Monitor
    public executorManager: ExecutorManager
    public reputationManager: InterfaceReputationManager
    public metrics: Metrics
    public eventManager: EventManager
    public gasPriceManager: GasPriceManager
    public bundleManager: BundleManager
    public logger: Logger

    private methodHandlers: Map<string, MethodHandler>
    private eip7702CodeCache: Map<Address, boolean>

    constructor({
        config,
        validator,
        mempool,
        executor,
        monitor,
        executorManager,
        reputationManager,
        bundleManager,
        metrics,
        eventManager,
        gasPriceManager
    }: {
        config: AltoConfig
        validator: InterfaceValidator
        mempool: Mempool
        executor: Executor
        monitor: Monitor
        executorManager: ExecutorManager
        reputationManager: InterfaceReputationManager
        bundleManager: BundleManager
        metrics: Metrics
        eventManager: EventManager
        gasPriceManager: GasPriceManager
    }) {
        this.config = config
        this.validator = validator
        this.mempool = mempool
        this.executor = executor
        this.monitor = monitor
        this.executorManager = executorManager
        this.reputationManager = reputationManager
        this.metrics = metrics
        this.eventManager = eventManager
        this.gasPriceManager = gasPriceManager
        this.bundleManager = bundleManager

        this.logger = config.getLogger(
            { module: "rpc" },
            {
                level: config.rpcLogLevel || config.logLevel
            }
        )

        this.methodHandlers = new Map()
        this.eip7702CodeCache = new Map()

        registerHandlers(this)
    }

    registerHandler(handler: MethodHandler) {
        this.methodHandlers.set(handler.method, handler)
    }

    async handleMethod(request: BundlerRequest, apiVersion: ApiVersion) {
        const handler = this.methodHandlers.get(request.method)
        if (!handler) {
            throw new RpcError(
                "Method not supported",
                ValidationErrors.InvalidFields
            )
        }

        return await handler.handler({
            rpcHandler: this,
            params: request.params,
            apiVersion
        })
    }

    ensureEntryPointIsSupported(entryPoint: Address) {
        if (!this.config.entrypoints.includes(entryPoint)) {
            throw new RpcError(
                `EntryPoint ${entryPoint} not supported, supported EntryPoints: ${this.config.entrypoints.join(
                    ", "
                )}`,
                ValidationErrors.InvalidFields
            )
        }
    }

    ensureDebugEndpointsAreEnabled(methodName: string) {
        if (!this.config.enableDebugEndpoints) {
            throw new RpcError(
                `${methodName} is only available in development environment`
            )
        }
    }

    // diverges from upstream #663: ports only the 0.9 paymaster-signature
    // check into this synchronous pre-hash step; upstream also moves the
    // gas-field checks here and splits preMempoolChecks into
    // validateUserOpGasPrice, while the fork keeps preMempoolChecks whole and
    // throws ValidationErrors.InvalidFields where upstream uses
    // ERC7769Errors.InvalidFields, see ADR 0008
    validateUserOpFields({
        userOp,
        entryPoint,
        isEstimation = false
    }: {
        userOp: UserOperation
        entryPoint: Address
        isEstimation?: boolean
    }): [boolean, string] {
        // Check for 0x7702 factory without eip7702Auth
        if (
            !userOp.eip7702Auth &&
            isVersion07(userOp) &&
            (userOp.factory === "0x7702" ||
                userOp.factory === "0x7702000000000000000000000000000000000000")
        ) {
            return [
                false,
                "Invalid EIP-7702 userOperation: factory is 0x7702 but eip7702Auth is not provided."
            ]
        }

        // diverges from upstream #663: rejects a paymasterSignature sent to an
        // EntryPoint before 0.9 (spec D14). viem packs any present signature,
        // "0x" included, but hashes only the magic, while those EntryPoints
        // hash the whole paymasterAndData, so the hashes would disagree, see
        // ADR 0008
        if (
            "paymasterSignature" in userOp &&
            userOp.paymasterSignature &&
            !isVersion09(userOp, entryPoint)
        ) {
            return [
                false,
                "paymasterSignature is only supported on EntryPoint 0.9"
            ]
        }

        // diverges from upstream #655: rejects an empty paymasterSignature on
        // EntryPoint 0.9. viem treats "0x" as present and hashes only the
        // magic, while the EntryPoint reads length 0 as no signature and
        // hashes the whole paymasterAndData, so the hashes would disagree and
        // the mined userOp's receipt could not be found, see ADR 0008
        if (
            "paymasterSignature" in userOp &&
            userOp.paymasterSignature === "0x" &&
            isVersion09(userOp, entryPoint)
        ) {
            return [false, "paymasterSignature must be non-empty or omitted"]
        }

        // Skip gas/field checks during estimation
        if (isEstimation) {
            return [true, ""]
        }

        // Validate paymaster signature for EntryPoint 0.9
        const paymasterSignatureError = validatePaymasterSignature({
            userOp,
            entryPoint
        })
        if (paymasterSignatureError) {
            return [false, paymasterSignatureError]
        }

        return [true, ""]
    }

    async preMempoolChecks(
        userOp: UserOperation,
        apiVersion: ApiVersion,
        boost = false
    ): Promise<[boolean, string]> {
        if (
            this.config.legacyTransactions &&
            userOp.maxFeePerGas !== userOp.maxPriorityFeePerGas
        ) {
            return [
                false,
                "maxPriorityFeePerGas must equal maxFeePerGas on chains that don't support EIP-1559"
            ]
        }

        if (apiVersion !== "v1" && !this.config.safeMode && !boost) {
            const { lowestMaxFeePerGas, lowestMaxPriorityFeePerGas } =
                await this.gasPriceManager.getLowestValidGasPrices()

            const maxFeePerGas = userOp.maxFeePerGas
            const maxPriorityFeePerGas = userOp.maxPriorityFeePerGas

            if (maxFeePerGas < lowestMaxFeePerGas) {
                return [
                    false,
                    `maxFeePerGas must be at least ${lowestMaxFeePerGas} (current maxFeePerGas: ${maxFeePerGas}) - use pimlico_getUserOperationGasPrice to get the current gas price`
                ]
            }

            if (maxPriorityFeePerGas < lowestMaxPriorityFeePerGas) {
                return [
                    false,
                    `maxPriorityFeePerGas must be at least ${lowestMaxPriorityFeePerGas} (current maxPriorityFeePerGas: ${maxPriorityFeePerGas}) - use pimlico_getUserOperationGasPrice to get the current gas price`
                ]
            }
        }

        if (userOp.verificationGasLimit < 10000n) {
            return [false, "verificationGasLimit must be at least 10000"]
        }

        if (!boost && userOp.preVerificationGas === 0n) {
            return [
                false,
                "userOperation preVerification gas must be larger than 0"
            ]
        }

        if (userOp.verificationGasLimit === 0n) {
            return [
                false,
                "userOperation verification gas limit must be larger than 0"
            ]
        }

        const gasLimits = calculateAA95GasFloor({
            userOps: [userOp],
            beneficiary: privateKeyToAddress(generatePrivateKey())
        })

        if (gasLimits > this.config.maxGasPerBundle) {
            return [
                false,
                `User operation gas limits exceed the max gas per bundle: ${gasLimits} > ${this.config.maxGasPerBundle}`
            ]
        }

        return [true, ""]
    }

    async validateEip7702Auth({
        userOp,
        validateSignature
    }: { userOp: UserOperation; validateSignature: boolean }): Promise<
        [boolean, string]
    > {
        if (!userOp.eip7702Auth) {
            return [true, ""]
        }

        if (!this.config.codeOverrideSupport) {
            return [false, "eip7702Auth is not supported on this chain"]
        }

        // Check that auth is valid.
        const delegationDesignator =
            "address" in userOp.eip7702Auth
                ? userOp.eip7702Auth.address
                : userOp.eip7702Auth.contractAddress

        // Validate ECDSA signature components during submission only
        // (during estimation, users send stub authorizations with dummy r/s)
        if (validateSignature) {
            // diverges from upstream #709: our RPC schema accepts an empty hex
            // ("0x") for r and s, and BigInt("0x") throws, which the RPC
            // server returns as an internal error; reject it like zero, see
            // ADR 0008
            if (
                userOp.eip7702Auth.r === "0x" ||
                userOp.eip7702Auth.s === "0x"
            ) {
                return [
                    false,
                    "Invalid EIP-7702 authorization: Invalid ECDSA signature (r and s must be in [1, secp256k1.n))"
                ]
            }

            const SECP256K1_N =
                0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
            const r = BigInt(userOp.eip7702Auth.r)
            const s = BigInt(userOp.eip7702Auth.s)

            if (r < 1n || r >= SECP256K1_N || s < 1n || s >= SECP256K1_N) {
                return [
                    false,
                    "Invalid EIP-7702 authorization: Invalid ECDSA signature (r and s must be in [1, secp256k1.n))"
                ]
            }

            // Enforce EIP-2 low-S: signatures with s > secp256k1n/2 are invalid.
            // https://github.com/ethereum/EIPs/blob/bbc3f958/EIPS/eip-7702.md#L111
            if (s > SECP256K1_N / 2n) {
                return [
                    false,
                    "Invalid EIP-7702 authorization: Invalid ECDSA signature (s must be <= secp256k1.n/2)"
                ]
            }
        }

        // Fetch onchain data in parallel
        const [sender, nonceOnChain, delegateCode] = await Promise.all([
            validateSignature
                ? recoverAuthorizationAddress({
                      authorization: {
                          address: delegationDesignator,
                          chainId: userOp.eip7702Auth.chainId,
                          nonce: userOp.eip7702Auth.nonce,
                          r: userOp.eip7702Auth.r,
                          s: userOp.eip7702Auth.s,
                          v: userOp.eip7702Auth.v,
                          yParity: userOp.eip7702Auth.yParity
                      }
                  })
                : Promise.resolve(userOp.sender),
            this.config.publicClient.getTransactionCount({
                address: userOp.sender
            }),
            this.eip7702CodeCache.has(delegationDesignator)
                ? Promise.resolve("has-code")
                : this.config.publicClient.getCode({
                      address: delegationDesignator
                  })
        ])

        if (
            userOp.eip7702Auth.chainId !== this.config.chainId &&
            userOp.eip7702Auth.chainId !== 0
        ) {
            return [
                false,
                "Invalid EIP-7702 authorization: The chainId does not match the userOperation sender address"
            ]
        }

        if (![0, 1].includes(userOp.eip7702Auth.yParity)) {
            return [
                false,
                "Invalid EIP-7702 authorization: The yParity value must be either 0 or 1"
            ]
        }

        if (nonceOnChain !== userOp.eip7702Auth.nonce) {
            return [
                false,
                "Invalid EIP-7702 authorization: The nonce does not match the userOperation sender address"
            ]
        }

        if (sender !== userOp.sender) {
            return [
                false,
                "Invalid EIP-7702 authorization: The recovered signer address does not match the userOperation sender address"
            ]
        }

        if (isVersion06(userOp) && userOp.initCode !== "0x") {
            return [
                false,
                "Invalid EIP-7702 authorization: UserOperation cannot contain initCode."
            ]
        }

        if (
            isVersion07(userOp) &&
            userOp.factory !== "0x7702" &&
            userOp.factory !== "0x7702000000000000000000000000000000000000" &&
            userOp.factory !== null
        ) {
            return [
                false,
                "Invalid EIP-7702 authorization: factory must be null or 0x7702."
            ]
        }

        // Check delegation designator
        if (delegationDesignator === zeroAddress) {
            return [
                false,
                "Invalid EIP-7702 authorization: Cannot delegate to the zero address."
            ]
        }

        // Use the delegateCode we already got from Promise.all
        const hasCode = this.eip7702CodeCache.has(delegationDesignator)

        if (!hasCode) {
            if (delegateCode === undefined || delegateCode === "0x") {
                return [
                    false,
                    `Invalid EIP-7702 authorization: Delegate ${delegationDesignator} has no code.`
                ]
            }

            this.eip7702CodeCache.set(delegationDesignator, true)
        }

        return [true, ""]
    }

    async getNonceSeq(userOp: UserOperation, entryPoint: Address) {
        const entryPointContract = getContract({
            address: entryPoint,
            abi: isVersion06(userOp) ? EntryPointV06Abi : EntryPointV07Abi,
            client: {
                public: this.config.publicClient
            }
        })

        const [nonceKey] = getNonceKeyAndSequence(userOp.nonce)

        const getNonceResult = await entryPointContract.read.getNonce(
            [userOp.sender, nonceKey],
            {
                blockTag: "latest"
            }
        )

        const [_, currentNonceSeq] = getNonceKeyAndSequence(getNonceResult)

        return currentNonceSeq
    }
}
