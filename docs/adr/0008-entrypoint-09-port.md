# EntryPoint 0.9 port

Customers cannot use EntryPoint 0.9 on Ultra Relay. Upstream sync iteration 1,
PR 2 (ZER-1446 to ZER-1452), ports upstream Alto's EntryPoint 0.9 support and
the changes it builds on, one commit per upstream commit: local userOp hashing
with viem (#604), EntryPoint 0.9 itself (#655, #741), the paymaster-signature
and EIP-7702 checks (#663, #709, #712, #714, #740), and a script that
pre-deploys the new simulation contracts. PR 1 (#110) pinned today's hashing,
packing and bundler-paid behaviour in a fixture, so this PR can show that
EntryPoint 0.6 to 0.8 behave as before except where this record says otherwise.

## Mirror-upstream policy

We mirror upstream Alto where we can, so that future merges stay small:
upstream's code, names and error messages are kept word for word. We diverge
only where mirroring would break a goal of this port or something the fork
relies on. Each divergence is a row below and a code comment that says
`diverges from upstream #NNN: <why>, see ADR 0008`. The reference is
`upstream-alto/main` at `2fef849b` (2026-12-02).

## Mirror and diverge

| Area | Upstream | Ours | Why |
|---|---|---|---|
| `encodeUserOp` / `fillUserOpWithDummyData` export (#604) | private | exported | The hashing fixture tests import `encodeUserOp`; upstream `main` exports both again (`encodeUserOp.ts`), so keeping them exported avoids churn in a later merge |
| Resubmission hash (#643) | `add()` takes the whole `userOpInfo` and reuses its stored hash | `add()` keeps its signature and takes an optional `userOpHash`; `resubmitUserOp` passes `userOpInfo.userOpHash` | Keeps the fork's `add()` call sites unchanged. Without it, a userOp accepted by the old build and resubmitted under the new build is re-hashed to a value no on-chain UserOperationEvent carries, which makes receipt parsing throw for its whole bundle |
