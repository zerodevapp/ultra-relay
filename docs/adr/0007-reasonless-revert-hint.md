# Reasonless revert hint

When a simulated call reverts with no revert data, `eth_estimateUserOperationGas`
used to answer `UserOperation reverted during simulation with reason: 0x`. That
tells the customer nothing. We now add `; possibly insufficient sender balance`
to that one case.

## Context

The EVM rejects a value transfer that exceeds the sender balance before the
target contract runs, so there is no revert data at all. Customers saw
`reason: 0x` and could not tell what was wrong. We verified this on 2026-12-14
on entry points 0.6, 0.7 and 0.8, for both boosted and paid user operations.

## Decision

Add the suffix only when the data the estimator hands over is exactly `0x`.
This is done in `formatCallRevertReason` at the two call-phase sites in
`UnsafeValidator`: the failed retry in `validateHandleOp` and
`getExecutionResult`. The error code (`-32521`) and the message prefix are
unchanged. Data that is not exactly `0x` gets no hint. `AA23` failures keep
their raw message and `-32500`.

## Alternatives rejected

- **Re-simulate with a balance override.** It only proves the user operation is
  sensitive to the sender balance, costs two to four extra `eth_call`s, and
  collides with the rewrite of `eth_estimateUserOperationGas.ts` planned for the
  next PR.
- **Trace the call.** Slow, and it depends on the node supporting tracing.
- **Decode `callData`.** Account-specific, so it would need a decoder per
  account implementation.

## Mirror-upstream note

Upstream Alto returns the bare `0x`. Our divergence is a suffix that keeps the
existing RPC error contract (code and message prefix), so existing customer
integrations that match on them keep working.
The code comment above `formatCallRevertReason` says `see ADR 0007`.

## Consequence

Other reverts with empty data also get the hint, for example a call to an
address with no code or an explicit `revert()`. That is why the wording says
"possibly".

The hint is added to the data the estimator hands over when it is exactly
`0x`. Besides a call that sends more ETH than the sender holds (and other
reasonless call reverts such as a bare `revert()`), this also covers a
simulator out-of-gas during the verification or call gas binary search (empty
`returnData` from `searchRevertFailure` in
`src/rpc/estimation/gasEstimations07.ts`) and, in a contrived case, a top-level
simulation `Error("0x")` that the decoder in `src/rpc/estimation/utils.ts` has
already turned into the string `0x`.
