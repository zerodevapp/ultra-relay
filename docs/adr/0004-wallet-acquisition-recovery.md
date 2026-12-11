# Wallet acquisition recovery

`sendBundleToExecutor` waits for an executor wallet, then prices, simulates and
broadcasts the bundle. Its recovery `try` frees the wallet and requeues the
userOps on any unexpected throw, but wallet acquisition ran before that `try`.
The bundling tick starts `sendBundleToExecutor` without awaiting it, so a
failed `getWallet` (such as a Redis error on the pop) escaped as an unhandled
rejection. That shuts the process down and left the bundle's userOps parked in
processing. We move acquisition inside the recovery guard.

## Acquisition inside the recovery guard

A failed acquisition frees nothing (no wallet was taken), requeues the userOps
once under the reason `wallet_acquisition_failed`, and resolves `undefined`.
The recovery lives in one place, `recoverFailedSend`, for every caller: the
tick, stuck-bundle rotation and the two RPC methods (which still turn
`undefined` into their existing errors). It always resolves, so no caller
needs recovery of its own and nothing is requeued twice.

`ultra_relay_user_operations_resubmitted_total` gains a `reason` label (every
reason is a fixed string), so a wallet pool that keeps failing shows up as a
steady `wallet_acquisition_failed` rate instead of a quiet requeue every tick.
Alert on it, for example:

```
sum by (instance) (
  rate(ultra_relay_user_operations_resubmitted_total{reason="wallet_acquisition_failed"}[5m])
) > 0
```

sustained for a few minutes.

## A wallet this instance does not own shuts the process down

> **Superseded for the Redis sender manager.** It no longer throws
> `WalletNotFoundError`, and a restart no longer seeds the pool again. See
> "The wallet pool" below. The shutdown path stays in `ExecutorManager` for a
> sender manager that throws the error.

The Redis sender manager pops an address from the queue shared by all pods and
throws `WalletNotFoundError` when it is not one of this instance's keys. The
popped address is not pushed back, and the queue is only seeded at startup when
empty. Retrying that error every tick would discard one shared address per
attempt: during an executor-key rotation, with old and new pods overlapping on
one queue, the pool would empty within seconds, nothing would restart to
re-seed it, and every pod would wait for a wallet forever while health checks
still pass.

So for this error the userOps are requeued, then `recoverFailedSend` calls the
`requestShutdown` dependency, which `setupServer` wires to the existing
graceful shutdown. The restart re-seeds the queue. The request is explicit
rather than an unhandled rejection, so it works on every path: before this
change the RPC methods and stuck-bundle rotation caught the error, returned
or logged it, and never restarted. `ExecutorManager` requests the shutdown
once; later foreign pops during the shutdown are requeued the same way.

Every other acquisition failure, such as a Redis error on the pop (which
consumes no address), gets the recover-and-requeue behaviour above.

`resubmitUserOps` also catches and logs a failed drop of a userOp whose re-add
was refused; that drop was never awaited and could shut the process down.

## The wallet pool

The Redis sender manager kept free wallets in one list and seeded the list at
startup when it was empty. An empty list has two meanings: never seeded, or
every wallet leased. An instance that started in the second state pushed every
wallet again, and two instances could then send from one wallet.

The pool is now two sets, as in upstream Alto (#683, #762):

- `registered` holds every address an instance has registered. A wallet joins
  `available` only when it is new to `registered`, so a start never adds a
  leased wallet again. A wallet that is new to the config joins by itself.
- An address the instance has no key for is returned to `available`, with a
  warning, and the instance polls again. It is not discarded, because the
  owner cannot add it a second time.

Consequences:

- **A hard crash loses the wallets the instance held.** Nothing returns them,
  and a restart does not add them again. To recover, stop every instance of
  the chain, delete the `wallet-pool` keys of the chain, and start again. A
  clean shutdown stops the leasing first, waits for the wallet requests that
  are in flight, and then returns each wallet it holds. A return that fails
  (Redis is not available) is logged and the other wallets are still
  returned; the wallet of the failed return is lost the same way.
- **The gauge `walletsAvailable`** shows the shared pool. An instance that
  waits on an empty pool sets it to 0. No metric shows the number of
  registered wallets yet, so a lost wallet is visible only as a pool that is
  smaller than the wallet count when no bundle is in flight. Alert on a
  gauge that stays at 0, and on the time that a bundle waits for a wallet.
- **Replacing the executor keys** needs a bump of `WALLET_POOL_KEY_VERSION`,
  or the old addresses stay in the pool and every pop of one costs 100 ms.
  The version is a constant in the code, so a bump applies to every relay
  that is built from this code, not only to the chain with the new keys.
  Instances on different versions use different pools, and a wallet that is
  in both can be leased two times. Thus stop every instance of each chain in
  horizontal mode before the version with the bump starts.
- **Upgrade from the list.** There is no migration code. In the deploy that
  makes this upgrade, old instances keep the list and new instances use the
  pool, so one wallet can be leased from both until the old instances exit.
  Before this change a double lease needed an empty list at the moment an
  instance started. In this one deploy it can occur for the full time that
  old and new instances run together, and the number of collisions increases
  with the traffic. A collision delays a bundle and can increase a fee; the
  retry logic recovers. It ends with the deploy. For a chain with low
  traffic, deploy at a quiet time. For a chain with steady traffic, stop the
  old instances before the new ones start, or accept the collisions.
- **Rollback to the list** is not safe while new instances run. The upgrade
  does not empty the old list: the old instances return their wallets to it
  when they stop, so it still holds every wallet. An old instance that
  starts again leases from that list while the new instances lease the same
  wallets from the pool. Stop the new instances first.

## Known follow-ups

- **Executor-key rotation on the shared wallet pool**: new addresses now join
  by themselves and foreign ones are returned, but retired addresses stay in
  the pool until `WALLET_POOL_KEY_VERSION` changes. It still needs a way to
  retire an address at runtime.
- **Wallets held by an instance that died** are not reclaimed. That needs a
  lease per instance with a heartbeat.
- **A failed requeue write can lose a userOp silently**: `resubmitUserOps`
  removes the processing/submitted records before re-adding, and the store
  logs and swallows a failed outstanding write. The fix must keep the userOp
  recoverable, not just rethrow.
- **The gas/nonce failure branch can release a wallet twice** if its requeue
  rejects; the second release can free a wallet another bundle has since
  acquired.
- **Other paths still end in an unhandled rejection**: a failed bundling pass
  stops the tick, `replaceTransaction` is launched without a catch, and block
  watcher failures are not consumed.
