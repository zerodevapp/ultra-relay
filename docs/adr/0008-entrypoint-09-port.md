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
| viem version (#655) | `^2.43.3` in `src/package.json` and `test/e2e/package.json` | stays pinned at `2.56.8` | The fork pins viem exactly; 2.56.8 already ships everything #655 needs for 0.9 (`toPackedUserOperation` with `paymasterSignature`, `entryPoint09Address`/`entryPoint09Abi`, `getUserOperationHash` for `"0.9"`) |
| Changeset (#655) | adds `.changeset/yummy-insects-make.md` for `@pimlico/alto` | dropped | The fork does not release through changesets; a pending changeset would make the release workflow open a version PR |
| 7702 delegation overrides (#655 prerequisite, upstream `eip7702.ts` before #655) | de-duplicates by sender and keeps the last authorization | de-duplicates by sender and keeps the first | #640 puts only the first authorization per sender on chain (`getAuthorizationList`), so simulation must use the same delegate; viem rejects a state override that names one address twice |
| e2e 0.9 Simple7702 account (#655) | `toSimple7702SmartAccount` with an entryPoint object whose version is `"0.8"`, which falls back to the 0.8 Simple7702Account implementation | `toSimple7702SmartAccount({ entryPoint: "0.9" })`, viem's native option | viem 2.56.8 supports 0.9 directly, so the 0.9 rows exercise the 0.9 implementation (`0xa46cc63e…`) instead of the 0.8 one |
| OpenZeppelin remapping | auto-derived `@openzeppelin/contracts/` (v5.0.2 or v5.1.0 by directory order) | pinned to v5.0.2 | committed artifacts must equal every production builder's bytecode so CREATE2 addresses are predictable (ZER-1452); v5.0.2 matches the existing artifacts and v07's explicit imports |
| `unPackInitCode` (#741) | throws on the 2-byte `0x7702` initCode that #741 packs for a short-form userOp without factory data | an initCode exactly equal to `0x7702` unpacks to `{ factory: "0x7702", factoryData: null }`; any other short initCode still throws | Without it, `eth_getUserOperationByHash` returns null for every mined short-form 7702 userOp without factory data, which is what viem's Simple7702 account sends. Packing itself follows #741 word for word: `toViemUserOp` pads the marker to 20 bytes only when factory data is present |
| Banned opcodes for 0.9 (#655) | `TracerResultParserV07` checks only for 0.8, so 0.9 gets the 0.7 set: `PREVRANDAO` banned, `BLOBHASH` and `BLOBBASEFEE` allowed | 0.9 takes the 0.8 set (`getBannedOpCodes`) | 0.9 succeeds 0.8 and keeps its opcode rules; upstream did not extend this check when it added 0.9 |
| `pimlico_simulateAssetChange` on 0.9 | routes 0.9 to the 0.7 branch, which simulates against the 0.7 simulation contract and fails with an unrelated revert (`AA13 initCode failed or OOG` in our e2e test) | rejects 0.9 with `pimlico_simulateAssetChange does not support EntryPoint 0.9 yet` (`InvalidFields`) | Upstream has no 0.9 asset-change simulation; a clear error beats a misleading revert reason |
| `boost_sendUserOperation` paymaster guard (#655) | checks `paymaster`, `paymasterData` and the two paymaster gas limits | also rejects a non-empty `paymasterSignature` | The bundler pays a boosted userOp's gas, so any paymaster field is a client mistake; without the check a 0.9 `paymasterSignature` sent without a paymaster is accepted and silently dropped when the userOp is packed |
| `eth_getUserOperationByHash` on 0.9 | returns the paymaster-signature suffix (`signature ‖ uint16(length) ‖ magic`) merged into `paymasterData` | splits it back into `paymasterData` and `paymasterSignature` (`splitPaymasterSignature09`), reading the suffix the way the EntryPoint does; a zero length or a length that does not fit stays in `paymasterData` | The lookup returns the same fields the client sent |
| 0.9 block-number validity ranges | unsupported: the validators read `validAfter`/`validUntil` as timestamps | same as upstream | `eth_sendUserOperation`, `boost_sendUserOperation` and estimation reject a userOp whose validity range is in block numbers as not yet valid. `pimlico_sendUserOperationNow` skips those validators and the 0.9 filter override checks block numbers itself, so that path can include such userOps correctly. Follow-up after this PR |
| Pre-hash field checks (#663, partial) | `validateUserOpFields` holds the paymaster-signature check plus the gas-field checks that #663 moves out of `preMempoolChecks` (renamed `validateUserOpGasPrice`); called from `addToMempoolIfValid` and `pimlico_sendUserOperationNow` | `validateUserOpFields` holds only the paymaster-signature check (and the D14 check below); `preMempoolChecks` is unchanged. Called before hashing from `addToMempoolIfValid` (covers `eth_sendUserOperation` and `boost_sendUserOperation`), `pimlico_sendUserOperationNow`, and `eth_estimateUserOperationGas` with `isEstimation: true`, which skips the paymaster-signature check | Only `validatePaymasterSignature` is ported from #663; the rest of it (executor `internal_error` handling, renames, the gas-field move) is outside this port. Upstream wires estimation in #712; we wire it now so the D14 check also covers estimation, and estimation must accept paymaster stub data that carries the signature suffix inside `paymasterData` |
| Pre-hash field check error code (#663) | `ERC7769Errors.InvalidFields` | `ValidationErrors.InvalidFields` | The fork has not taken #606's rename of the error enum; both are `-32602`, so clients see the same code |
| `paymasterSignature` before EntryPoint 0.9 (spec D14) | no check | `validateUserOpFields` rejects any present `paymasterSignature` (including `"0x"`) on a non-0.9 EntryPoint with `paymasterSignature is only supported on EntryPoint 0.9`, for sends and estimation | viem hashes only the magic but packs `signature ‖ uint16(length) ‖ magic`; EntryPoint 0.7 and 0.8 hash the whole `paymasterAndData`, so our userOp hash and the on-chain one would disagree and receipt lookup would fail. viem's packer treats `"0x"` as present, so the check uses the same presence test |
| Paymaster-signature magic compare (#663, spec D15) | compares the last 8 bytes of `paymasterData` to `0x22e325a297439656` as strings, so an upper-case magic passes | compares case-insensitively | The RPC schema keeps the client's hex case and the EntryPoint reads bytes, so an upper-case magic is the same placeholder and must be rejected too |
