// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import "account-abstraction-v9/core/UserOperationLib.sol";
import "account-abstraction-v9/core/Helpers.sol";
import {IPaymaster} from "account-abstraction-v9/interfaces/IPaymaster.sol";
import {IEntryPoint} from "account-abstraction-v9/interfaces/IEntryPoint.sol";

contract TestPaymasterV09 is IPaymaster {
    using UserOperationLib for PackedUserOperation;

    IEntryPoint public immutable entryPoint;

    constructor(IEntryPoint _entryPoint) {
        entryPoint = _entryPoint;
    }

    function deposit() public payable {
        entryPoint.depositTo{value: msg.value}(address(this));
    }

    function validatePaymasterUserOp(
        PackedUserOperation calldata userOp,
        bytes32, /*userOpHash*/
        uint256 /*requiredPreFund*/
    ) public view override returns (bytes memory context, uint256 validationData) {
        // Sponsor any userOperation that carries an EntryPoint 0.9 paymaster signature
        // (paymasterData || signature || uint16(length) || PAYMASTER_SIG_MAGIC).
        if (UserOperationLib.getPaymasterSignature(userOp.paymasterAndData).length > 0) {
            return ("", _packValidationData(false, 0, 0));
        }

        // Otherwise behave like TestPaymasterV07: return false if there are paymasterData bytes
        // (this allows us to test failing conditions).
        if (userOp.paymasterAndData.length > (20 + 16 + 16)) {
            return ("", _packValidationData(true, 0, 0));
        }

        // By default sponsor all userOperations.
        return ("", _packValidationData(false, 0, 0));
    }

    function postOp(PostOpMode, bytes calldata, uint256, uint256) external {}
}
