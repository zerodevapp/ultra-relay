# Glamsterdam gas support

Ethereum mainnet switches to the Glamsterdam fork on 26 January 2027 at 14:40:23
UTC, and the fork raises several gas prices. The one that hurts us most is an
EIP-7702 authorization (a signature that lets a plain account act as a smart
account). For an account that does not exist yet it goes from 25,000 gas to
235,606 gas. The relay assumed 40,000 when it set a bundle's gas limit and
quoted 25,000, so a new account's first bundle ran out of gas and the customer
was quoted too little.

ZER-1504 ports upstream Alto's support for the fork, one commit per upstream
commit, and adds three things upstream does not have: bundle pricing that counts
the new gas, a gas reserve for refunds, and end-to-end tests of the failures we
care about. The EIPs behind the fork's changes that matter here:

- EIP-7976 raises the calldata floor (the least gas a transaction is charged for
  the size of its calldata) to 64 gas per byte.
- EIP-2780 prices a transaction's base cost by the resources it uses, so an
  authorization costs more for an account that is new or not yet delegated.
- EIP-8037 raises the gas for creating new state, such as an account or a
  storage slot.

All of it sits behind `--glamsterdam-enabled`, which is off by default.

## Mirror-upstream policy

We mirror upstream Alto where we can, so that future merges stay small:
upstream's code, names and error messages are kept word for word. We diverge
only where mirroring would break a goal of this port or something the fork
relies on. Each divergence in behaviour or layout is a row below, and most also
have a code comment that says `diverges from upstream #NNN: <why>, see ADR
0009`. The reference is `upstream-alto/main` at `214b76b7`.

## Decisions

### Bundle gas has one source

The entry check, packing and the bundle gas limit all call
`getLocalBundleGasLimit`, because ADR 0001 relies on packing predicting the gas
limit we submit. With `rpc-gas-estimate`, the submitted limit comes from the
node instead. The function returns 105% of the larger of two numbers:

- the gas the EntryPoint must see, plus authorization gas, plus the refund
  reserve;
- the calldata floor.

Authorization gas is counted once per sender: 235,606 with `supports-eip2780`
(7,816 base, 9,000 account write, 183,600 new account, 35,190 delegation),
otherwise 40,000. The relay does not know the account's state at inclusion time,
so it assumes the worst case.

### Quotes

With `supports-eip2780`, the quote (`preVerificationGas`) charges an
authorization by the account's state: 16,816 always, 183,600 more if the account
does not exist, and 35,190 more if it is not delegated and the authorization
sets a delegate. With the flag off it charges 25,000. With `supports-eip8037` it
adds 97,920 when no paymaster pays and the account's EntryPoint deposit is zero.

When the calldata floor sets the quote, the quote deducts only the gas the
EntryPoint is sure to bill on top of `preVerificationGas`, with one small
exception under "Known limits". EntryPoint 0.6 bills only the gas a userOp uses,
so nothing is deducted. EntryPoint 0.7 to 0.9 also bill 10% of the unused call
gas, so 10% of `callGasLimit` is deducted, after dividing out our own
`v7-call-gas-limit-multiplier`. The gas a userOp really uses is not known when we
quote, so such a userOp can pay more than the chain charges for it.

With `supports-eip7976`, an ordinary 0.6 userOp gets a higher
`preVerificationGas` than with all flags off: about 20% to 40% more for a single
ERC-20 transfer, and about 2.5 times as much for a batch of ten.

### Refund reserve

The EntryPoint refunds unused gas money into the account's deposit after it has
fixed the bill. When that deposit was empty, the write costs 97,920 gas that
nothing else in the limit covers. With `supports-eip8037`, the bundle gas limit
adds 97,920 for each userOp that has no paymaster and a `maxFeePerGas` above
zero. Boosted userOps get no refund, and a paymaster's deposit already exists.
We do not read the deposits: it costs network calls and can be out of date by
the time the bundle lands.

### Pricing

The bid is the bundle's fees divided by the gas the relay expects to pay for. A
transaction is charged the larger of its total gas, including authorizations,
and the calldata floor, plus any chain-specific overhead:

```
executionGas  = simulated gas + 21,000 + authorization gas (only with supports-eip2780)
bundleGasUsed = max(executionGas, calldata floor) + chain-specific overhead
```

Without this, a new account's first paid userOp would cost the relay about twice
what it earns. The price we pay at the current base fee is never below the
network's. The fee cap (`maxFeePerGas`) can be below the network's, as it
already can for ordinary paid userOps, so a missed block can trigger a
replacement sooner. On Arbitrum the gas price does not come from the bid, so
this does not apply.

### The RPC estimate's sender

With `rpc-gas-estimate`, the bundle's gas is estimated from an executor, not the
utility wallet, because some paymasters accept only our executors. This mirrors
upstream `2fef849b`; ADR 0006 records it.

### The gas cap

The cap stays at 16,777,216 gas on mainnet. The fork allows larger transactions,
but gas above that amount goes into a separate pool that contracts cannot see,
so our simulation cannot measure it.

### Test chain

Only the new end-to-end test chain uses Foundry v1.11.0, which supports the new
rules. `AMSTERDAM_ANVIL_BIN` names that binary. Contract builds keep their
Foundry version, because the version changes the contracts' on-chain addresses.

## Mirror and diverge

| Area | Upstream | Ours | Why |
|---|---|---|---|
| Fixed gas overheads (#559) | `fixedGasOverhead` 9,830, `perUserOp` 7,260 | 21,000 and 18,300 | We keep our older, higher quotes |
| Gas deducted from a calldata floor quote (#559) | 10% of both gas limits on 0.6; 10% of `callGasLimit` and `paymasterPostOpGasLimit` on 0.7 to 0.9 | nothing on 0.6; 10% of `callGasLimit` on 0.7 to 0.9, divided by its multiplier as upstream does | The quote may deduct only gas the EntryPoint is sure to bill. 0.6 does not bill unused gas, and the post-op limit is not always billed |
| Exports of the fee code (#616) | exports `calcMonadPvg` and `getArbitrumL1GasEstimate` | exports neither | We have not ported upstream's Monad chain type, and Arbitrum keeps its own estimate |
| Arbitrum L1 estimate (#616) | shared estimate that passes `removeZeros: false` | the quote and its check price the dummy-filled userOp | Changing it changes prices, which is outside this port |
| Arbitrum validation (#634, #637) | uses the minimum L2 base fee and accepts 95% of the result | uses the current L2 base fee, with no tolerance | Same reason |
| Chain types (#698) | has Citrea, has no Abstract | has Abstract, no Citrea | These are the chain types each side supports |
| Abstract fee code (#779, #776, #782, #784) | none | `l2/abstract.ts` builds its base cost and dynamic cost with the four `supports-*` flags off | Abstract does not price gas like Ethereum, and its formula multiplies the base cost by eight |
| Import of `encodeHandleOpsCalldata` (#779) | from `@alto/executor` | from `executor/utils` directly | The index loads `filterOpsAndEstimateGas`, which imports the fee code back |
| Where bundle gas is calculated (#775, #776) | inline in `getBundleGasLimit`; only the submitted limit changes | `getEip7702AuthGas`, `getCalldataFloorGas` and `getLocalBundleGasLimit`, also used by the entry check and packing | The bundle caps need packing to predict the submitted limit |
| Safety margin (#725, not taken) | scales the limit by `executorGasMultiplier` | a fixed 105%; the executor still applies the multiplier when it sends | We have not taken #725. The RPC estimate path is not scaled here either |
| RPC estimate without authorizations (#676) | passes `authorizationList: undefined` | leaves the key out | Keeps today's request |
| Name of the RPC estimate setting | `skipLocalGasCalculations` | `rpcGasEstimate` | Existing fork name |
| Refund reserve (#782) | bills the 97,920 but does not reserve it | the bundle gas limit, packing and the entry check reserve it | With tight gas limits, a self-paying deployment ran out of gas on every attempt on EntryPoint 0.7 to 0.9 |
| `hasPaymaster` (#619, needed by #782) | also used by the prefund calculation | copied, and used only for the new charge and reserve; the prefund calculation keeps its own check | #619 is not ported |
| Bid and authorization gas (#543) | left out | counted when `supports-eip2780` is on | The simulation fakes the delegations, so it never sees this gas. The legacy 40,000 is left out, so bids do not change with the flags off |
| Bid and calldata floor (#543) | ignored | the gas we divide by is never below it, also with `supports-eip7623` alone | The chain charges at least the calldata floor |
| Failed bundle simulation (#543, #567) | rejects every userOp in the bundle; after an on-chain revert, marks those that are not on chain as failed | puts them back and retries each one alone; after an on-chain revert, only those that are not on chain | A failed simulation is not a verdict on any one userOp (ADR 0006) |
| Order of the config checks (#781) | #781 has no startup check before the transform (#817 later added two) | our `.superRefine` runs before upstream's `.transform` | EntryPoint 0.9 without code override support must still fail at startup (ADR 0008) |
| Test harness (#780) | prool and fixed ports | our own process harness and free ports | Our harness has no prool, and several runs may share a machine |
| Test chain binary (#780) | moves everything to one newer Foundry nightly | a separate `AMSTERDAM_ANVIL_BIN`; the Foundry pin stays | The pinned version also builds the contracts |
| Test chain check (#780) | none | the harness checks the chain's gas rules at startup | A wrong binary gives a clear message |
| Test relay wallets (#780) | every extra relay gets the same accounts | each relay gets its own | Two relays on one chain could race for a wallet's nonce |
| Simulation flags in the 2780 and 7976 tests (#780) | not set | the fixed gas limit and split simulation calls are set | Without them no userOp lands |
| 7976 test (#780) | retries a failed send; deploys the account in the large calldata bundle | no retry; deploys first and checks the calldata floor | A retry or the deployment's gas would hide a limit below the calldata floor |
| 8037 test (#780) | accepts any rejection | checks the failure text, and that a plain estimate works | The test must fail for the reason it names |
| Test paymaster (#780) | takes extra data | ours with empty data, funded and confirmed before use | Ours needs no data, and Anvil 1.11 returns a hash before it mines |
| Receipt waits in the three upstream test files (#780) | viem's 120 s default | 20 s | The default is longer than the test timeout, so a failure gives no reason |
| `glamsterdam_bundles.test.ts` | none | tests for failed bundles, pricing, tight limits and allowlisting paymasters | Upstream does not test these |

## What changes with the switch off

- With `rpc-gas-estimate`, the estimate is sent from an executor.
- With `supports-eip7623`, the bundle gas limit, packing, the entry check and
  pricing respect the calldata floor. A bundle with a lot of calldata can get a
  lower bid.
- With `supports-eip7623`, a userOp whose calldata floor sets the quote can be
  quoted more, because the quote deducts less gas. Around the deploy, a userOp
  with an older quote can be rejected with `preVerificationGas is not enough`.
  Quoting again fixes it.
- With `fixed-gas-limit-for-estimation`, three more kinds of call carry it:
  EntryPoint 0.6 `simulateValidation`, the two safe-mode validation traces, and
  `pimlico_simulateAssetChange`.
- On every relay, several 7702 userOps from one account count as one
  authorization. Only one goes on chain.
- On every relay, the local gas limit can move by a few hundred gas, because its
  calldata now names an executor instead of the utility wallet.
- On every relay, a bundle whose simulation fails is put back, and each of its
  userOps is retried alone. Before, all of them were rejected (ADR 0006).
  `pimlico_sendUserOperationNow` still returns an error when the simulation
  fails, but the userOp is now queued and can land later.

## Turning it on

The switch is manual. It turns on `supports-eip7976`, `supports-eip2780`,
`supports-eip8037` and `split-simulation-calls`, and sets
`fixed-gas-limit-for-estimation` to 16,777,216 unless the operator set a value.
Each `supports-*` flag also works alone.

1. Deploy the sender fix for the RPC estimate to Ethereum Sepolia and mainnet
   before relying on the config-only stopgap (`rpc-gas-estimate` together with
   `fixed-gas-limit-for-estimation` at 16,777,216 or below).
2. Deploy the new simulation contracts on mainnet before the fork (ZER-1452).
   They are much cheaper to deploy before it.
3. Once ZER-1452 and this change are merged, deploy that build to Ethereum
   Sepolia and turn on `glamsterdam-enabled` with `rpc-gas-estimate` off. Check
   that a boosted 7702 userOp from an empty account lands in its first bundle.
   The build matters: an older build ignores the unknown option without an
   error, so the switch looks on and does nothing.
4. Deploy the same build to mainnet, and have the stopgap (`rpc-gas-estimate`
   and the fixed simulation gas limit) on before the fork. Turn on
   `glamsterdam-enabled` as close to the fork time as practical. Some days
   later, remove `rpc-gas-estimate`, then repeat the check from step 3.
   `fixed-gas-limit-for-estimation` can stay at 16,777,216 or below, or be
   unset, because the switch sets it.
   - Switching early quotes a new 7702 account about 230,000 gas too much, and
     about 340,000 when that account also pays for itself with an empty deposit.
     It also raises ordinary 0.6 quotes (see "Quotes").
   - Switching late undercharges until the change is live.
   - Around the switch, userOps quoted at the old prices can be rejected with
     `preVerificationGas is not enough`. Quoting again fixes it.
5. Either this support or the stopgap must be live at the fork. With neither,
   new accounts' userOps do not land. With only the stopgap, bundles land but
   quotes stay too low, and paid 7702 userOps from new accounts lose money. The
   stopgap needs both settings. With `rpc-gas-estimate` alone, the simulations
   undercount the gas for new state. On a local test chain, bundles that create
   an account then went out with a gas limit above 16,777,216, and the EntryPoint
   billed paid userOps for less gas than the bundle used.

A relay that turns the switch on must have `fixed-gas-limit-for-estimation` at
16,777,216 or below, or unset. A higher value is accepted without a warning, as
upstream, and the simulation then undercounts gas.

Do not set `glamsterdam-enabled` or any of the three new `supports-*` flags on
Abstract. Its own fee code turns them off, but both RPC methods add the ordinary
base component for every chain.

## Calldata settings

- The EIP-7976 quote uses `eip7976-floor-per-token-gas` and
  `eip7623-tokens-per-nonzero-byte`. The bundle gas limit and the bid use
  `eip7976-floor-per-byte-gas`. Changing one side does not change the other.
- `calldata-non-zero-byte-gas` is stored but not used, as upstream.

## Known limits

- With the switch on, an explicit `false` for `split-simulation-calls` or a
  `supports-*` flag is overridden without a warning, as upstream.
- There is no startup check on `fixed-gas-limit-for-estimation`, as upstream.
  Its help text mentions only bundle estimation, but the limit now also covers
  validation, traces and asset-change simulation.
- The executor applies `executor-gas-multiplier` and rounds the gas limit up to
  a multiple of 4,337 after the cap check. At the default multiplier of 100, a
  nearly full bundle can end up to 4,336 gas over the cap; a higher multiplier
  adds to that. Before the fork the node rejects such a transaction and each
  userOp is retried alone. After the fork the node accepts it, but the
  EntryPoint cannot see the gas above the cap, so up to 4,336 gas may go
  unbilled at the default multiplier.
- The entry check, packing and the submitted transaction encode different wallet
  addresses. The results differ by a few hundred gas, which the 5% margin covers.
- On EntryPoint 0.6, `simulateHandleOp` runs from the utility wallet, so a
  paymaster that accepts only our executors fails there. Upstream fixed this in
  #817.
- On EntryPoint 0.9, the bundle simulation still applies the AA95 check, as
  upstream. The check compares the gas left with the userOp's gas limits, not
  with what it uses, so it can reject a valid userOp with a very high gas limit.
- EntryPoint 0.8 and 0.9 do not bill unused call gas of 40,000 or less, so up to
  4,000 gas of the quote's deduction may not be collected.
- A 0.6 quote counts the signature and `paymasterAndData` about twice, as
  upstream. This matters more with `supports-eip7976`, where the calldata floor
  sets the quote of ordinary 0.6 userOps.
- The bid ignores the ordinary calldata cost (4 or 16 gas per byte), as upstream.
- `pimlico_sendUserOperationNow` does not check `preVerificationGas`.
- The entry check against `max-gas-per-bundle` does not count authorization gas,
  as upstream. A userOp in that narrow band is sent alone.
- `hasPaymaster` counts the zero address as a paymaster, and EntryPoint 0.6 and
  0.7 do not. Validation refuses such a userOp with AA30.
- `transaction-gas-stipend` stays at 21,000. The fork's figure for our
  transactions is 15,000, so quotes include 6,000 gas of extra margin.
