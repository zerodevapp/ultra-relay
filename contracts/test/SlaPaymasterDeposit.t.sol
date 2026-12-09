// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {Test} from "forge-std/Test.sol";
import {EntryPoint} from "@account-abstraction-v7/core/EntryPoint.sol";
import {IEntryPoint} from "@account-abstraction-v7/interfaces/IEntryPoint.sol";
import {IAccount} from "@account-abstraction-v7/interfaces/IAccount.sol";
import {IPaymaster} from "@account-abstraction-v7/interfaces/IPaymaster.sol";
import {PackedUserOperation} from "@account-abstraction-v7/interfaces/PackedUserOperation.sol";

contract ReplayAccount is IAccount {
    bool public executed;

    function validateUserOp(PackedUserOperation calldata, bytes32, uint256)
        external pure returns (uint256)
    {
        return 0;
    }

    function execute() external {
        executed = true;
    }
}

contract ReplayPaymaster is IPaymaster {
    function validatePaymasterUserOp(PackedUserOperation calldata, bytes32, uint256)
        external pure returns (bytes memory, uint256)
    {
        return ("", 0);
    }

    function postOp(PostOpMode, bytes calldata, uint256, uint256) external {}
}

contract SlaPaymasterDepositTest is Test {
    function testSameSubmissionAfterPaymasterRefill() external {
        EntryPoint entryPoint = new EntryPoint();
        ReplayAccount account = new ReplayAccount();
        ReplayPaymaster paymaster = new ReplayPaymaster();
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = PackedUserOperation({
            sender: address(account),
            nonce: 0,
            initCode: "",
            callData: abi.encodeCall(account.execute, ()),
            accountGasLimits: bytes32((uint256(150_000) << 128) | 100_000),
            preVerificationGas: 50_000,
            gasFees: bytes32((uint256(1 gwei) << 128) | 1 gwei),
            paymasterAndData: abi.encodePacked(address(paymaster), uint128(100_000), uint128(100_000)),
            signature: ""
        });
        address payable beneficiary = payable(makeAddr("bundler"));

        vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, uint256(0), "AA31 paymaster deposit too low"));
        entryPoint.handleOps(ops, beneficiary);
        assertFalse(account.executed());
        assertEq(entryPoint.getNonce(address(account), 0), 0);

        vm.deal(address(this), 1 ether);
        entryPoint.depositTo{value: 1 ether}(address(paymaster));
        entryPoint.handleOps(ops, beneficiary);
        assertTrue(account.executed());
        assertEq(entryPoint.getNonce(address(account), 0), 1);
    }
}
