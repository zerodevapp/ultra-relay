# E2E tests

The suite starts an isolated Prague Anvil chain and the bundler from TypeScript
source on temporary local ports. It deploys EntryPoints and test accounts for
versions 0.6, 0.7 and 0.8, and stops both processes on completion or setup failure.
It does not exercise the production Docker image or a deployed chain endpoint.

## Run

Prerequisites: Node.js 22+, pnpm, and Foundry with Prague support. Install
dependencies and build the simulation artifacts first:

```sh
pnpm install
pnpm run build:contracts
pnpm --filter e2e run test:ci
```

Run the boosted subset:

```sh
pnpm --filter e2e run test:boosted
```

Run a specific test:

```sh
pnpm --filter e2e exec vitest run tests/boosted-accounting.test.ts
```

The harness uses `alto-config.json` and public Anvil development keys. It does
not load developer dotenv files or inherit credentials, remote storage settings,
or telemetry configuration into the child processes. Docker Compose is not
required for these commands.

## Glamsterdam tests

The `glamsterdam_*` tests start a second Anvil with the gas rules of the
Glamsterdam fork, and their own relays on it. That needs Foundry v1.11.0: v1.5.1
does not have those rules, and v1.9.0 estimates too little gas for EIP-7702
authorizations. Download the release into a directory of its own and point the
tests at its `anvil`:

```sh
export AMSTERDAM_ANVIL_BIN=/path/to/foundry-v1.11.0/anvil
pnpm --filter e2e exec vitest run tests/glamsterdam_
```

Without the variable the tests use the `anvil` on your `PATH`. If that one is
too old, they fail and say so; they are never skipped.

Do not upgrade your main Foundry for this. It builds the simulation contracts,
and its version changes their metadata, and so their on-chain addresses.

## Boosted gas accounting

`boosted-accounting.test.ts` exercises both `boost_sendUserOperation` and the
zero-fee path of `eth_sendUserOperation` using generated, unfunded accounts:

- Estimate with both fee fields zero from the start; sign and execute without a
  paymaster or EntryPoint deposit.
- Execute regular 4337 accounts, fresh 7702 delegations and subsequent delegated
  calls; verify counter storage changes and delegation code.
- Compare userOperation receipts with independently fetched transaction receipts
  and EntryPoint events, preserving zero `actualGasCost`.
- Compare aggregate reported gas priced at the mined transaction's effective gas
  price with measured transaction cost, counting a shared bundle only once.
- Exercise mixed-account bundles and large calldata.

### Known zero-PVG shortfall

The default suite **characterizes current behavior**, including operations with
`preVerificationGas = 0`. These cases must execute successfully and demonstrate
that reported gas priced at the transaction gas price is **less than the actual
transaction fee**. A green default suite therefore does not certify admission
control or universal cost coverage.

The opt-in strict gate instead requires insufficient-PVG operations to be
rejected, across both submission methods, API v1/v2, account types and supported
EntryPoint versions:

These are request-surface combinations, not four independent admission paths.
Every operation in this gate has zero fees and enters the shared boosted path;
the current implementation bypasses PVG validation for all of them. The gate
checks that future boosted enforcement is reachable through each endpoint/API
combination. It does not test non-boosted fee/PVG policy or prove L1-fee coverage.

```sh
pnpm --filter e2e run test:boosted:strict
```

**This command is expected to fail against the current production code.** It does
not enable enforcement or modify the bundler configuration. Use it to qualify a
separate enforcement change; update the default characterization when admission
behavior intentionally changes.

### Scope

These are generic protocol and gas-accounting tests. Fixtures are generated
locally and contain no customer data, private service integrations or pricing
rules. Cost arithmetic uses integers in native base units.

Anvil does not model rollup data/operator fees. Per-chain qualification still
needs an independent, chain-aware total-fee calculation and actual Docker/remote
endpoint tests. Successful-bundle coverage also does not account for separately
mined reverted bundles, cancellations or other executor expenses.
