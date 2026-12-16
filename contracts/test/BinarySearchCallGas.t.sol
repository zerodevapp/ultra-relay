// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import "forge-std/Test.sol";

import {PimlicoSimulations} from "../src/PimlicoSimulations.sol";
import {IEntryPointSimulations} from "../src/IEntryPointSimulations.sol";
import {EntryPointSimulations09} from "../src/v09/EntryPointSimulations.sol";
import {PackedUserOperation} from "account-abstraction-v7/interfaces/PackedUserOperation.sol";

import {EntryPoint as EntryPoint09} from "account-abstraction-v9/core/EntryPoint.sol";
import {IEntryPoint as IEntryPoint09} from "account-abstraction-v9/interfaces/IEntryPoint.sol";
import {IAccount as IAccount09} from "account-abstraction-v9/interfaces/IAccount.sol";
import {IAccountExecute as IAccountExecute09} from "account-abstraction-v9/interfaces/IAccountExecute.sol";
import {PackedUserOperation as PackedUserOperation09} from "account-abstraction-v9/interfaces/PackedUserOperation.sol";

// Account whose executeUserOp reverts unless it receives the real userOpHash.
// It accepts any signature and needs no prefund (the test uses zero gas fees).
contract ExecuteUserOpHashCheckingAccount is IAccount09, IAccountExecute09 {
    error WrongUserOpHash(bytes32 received, bytes32 expected);

    IEntryPoint09 public immutable entryPoint;

    constructor(IEntryPoint09 _entryPoint) {
        entryPoint = _entryPoint;
    }

    function validateUserOp(PackedUserOperation09 calldata, bytes32, uint256) external pure returns (uint256) {
        return 0;
    }

    function executeUserOp(PackedUserOperation09 calldata userOp, bytes32 userOpHash) external view {
        bytes32 expected = entryPoint.getUserOpHash(userOp);
        if (userOpHash != expected) revert WrongUserOpHash(userOpHash, expected);
    }
}

contract BinarySearchCallGasTest is Test {
    PimlicoSimulations pimlicoSim;
    EntryPoint09 entryPoint09;
    EntryPointSimulations09 entryPointSimulations09;
    ExecuteUserOpHashCheckingAccount account;

    function setUp() public {
        pimlicoSim = new PimlicoSimulations();
        entryPoint09 = new EntryPoint09();
        entryPointSimulations09 = new EntryPointSimulations09();
        account = new ExecuteUserOpHashCheckingAccount(IEntryPoint09(address(entryPoint09)));
    }

    // The callGasLimit binary search must pass the real userOpHash to executeUserOp,
    // as the EntryPoint does on chain (upstream Alto #714).
    function testBinarySearchCallGas09_ExecuteUserOpGetsRealUserOpHash() public {
        PackedUserOperation memory userOp = PackedUserOperation({
            sender: address(account),
            nonce: 0,
            initCode: "",
            callData: abi.encodePacked(IAccountExecute09.executeUserOp.selector),
            accountGasLimits: bytes32((uint256(1_000_000) << 128) | uint256(1_000_000)),
            preVerificationGas: 50_000,
            gasFees: bytes32(0),
            paymasterAndData: "",
            signature: ""
        });

        // Same call as the bundler's estimation (gasEstimations07.ts performBinarySearch),
        // with its default initialMinGas, toleranceDelta and gasAllowance.
        IEntryPointSimulations.BinarySearchResult memory result = pimlicoSim.binarySearchCallGas(
            address(entryPointSimulations09),
            address(entryPoint09),
            new PackedUserOperation[](0),
            userOp,
            9_000,
            10_000,
            30_000_000
        );

        assertEq(uint256(result.resultType), uint256(IEntryPointSimulations.BinarySearchResultType.Success));
        assertTrue(result.successData.success, "executeUserOp reverted: the binary search passed a wrong userOpHash");
        assertGt(result.successData.gasUsed, 0);
    }
}
