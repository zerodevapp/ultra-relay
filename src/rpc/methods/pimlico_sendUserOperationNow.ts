import {
    RpcError,
    type UserOpInfo,
    type UserOperationBundle,
    ValidationErrors,
    pimlicoSendUserOperationNowSchema
} from "@alto/types"
import {
    dropNullPaymasterSignature,
    getUserOpHash,
    getViemEntryPointVersion,
    parseUserOpReceipt
} from "@alto/utils"
import { createMethodHandler } from "../createMethodHandler"

export const pimlicoSendUserOperationNowHandler = createMethodHandler({
    method: "pimlico_sendUserOperationNow",
    schema: pimlicoSendUserOperationNowSchema,
    handler: async ({ rpcHandler, params, apiVersion }) => {
        if (!rpcHandler.config.enableInstantBundlingEndpoint) {
            throw new RpcError(
                "pimlico_sendUserOperationNow endpoint is not enabled",
                ValidationErrors.InvalidFields
            )
        }

        const [receivedUserOp, entryPoint] = params
        rpcHandler.ensureEntryPointIsSupported(entryPoint)
        const userOp = dropNullPaymasterSignature({
            userOp: receivedUserOp,
            entryPoint
        })

        // Validate userOp fields (sync - fail fast before expensive async checks)
        const [fieldsValid, fieldsError] = rpcHandler.validateUserOpFields({
            userOp,
            entryPoint
        })
        if (!fieldsValid) {
            throw new RpcError(fieldsError, ValidationErrors.InvalidFields)
        }

        const userOpHash = getUserOpHash({
            userOp,
            entryPointAddress: entryPoint,
            chainId: rpcHandler.config.chainId
        })

        const [preMempoolValid, preMempoolError] =
            await rpcHandler.preMempoolChecks(userOp, apiVersion)

        if (!preMempoolValid) {
            throw new RpcError(preMempoolError, ValidationErrors.InvalidFields)
        }

        // Prepare bundle
        const userOpInfo: UserOpInfo = {
            userOp,
            userOpHash,
            addedToMempool: Date.now(),
            submissionAttempts: 0
        }

        // Derive version.
        const version = getViemEntryPointVersion(userOp, entryPoint)

        const bundle: UserOperationBundle = {
            entryPoint,
            userOps: [userOpInfo],
            version,
            submissionAttempts: 0
        }
        await rpcHandler.mempool.store.addProcessing({ entryPoint, userOpInfo })
        const result =
            await rpcHandler.executorManager.sendBundleToExecutor(bundle)

        if (!result) {
            throw new RpcError(
                "unhandled error during bundle submission",
                ValidationErrors.InvalidFields
            )
        }

        // Wait for receipt.
        const receipt =
            await rpcHandler.config.publicClient.waitForTransactionReceipt({
                hash: result,
                pollingInterval: 100
            })

        return parseUserOpReceipt(userOpHash, receipt)
    }
})
