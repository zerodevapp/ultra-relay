import { type Hex, toFunctionSelector } from "viem"
import { describe, expect, it } from "vitest"
import { tracerResultParserV06 } from "./TracerResultParserV06"
import { tracerResultParserV07 } from "./TracerResultParserV07"

const entryPoint = "0x0000000000000000000000000000000000000001"
const sender = "0x0000000000000000000000000000000000000002"
const target = "0x0000000000000000000000000000000000000003"

function trace(value: Hex, selector: Hex) {
    return {
        calls: [
            { type: "CALL", to: target, from: sender, method: "0x", value },
            { type: "RETURN", data: "0x" }
        ],
        callsFromEntryPoint: [
            {
                topLevelMethodSig: selector,
                opcodes: {},
                access: {},
                contractSize: {},
                extCodeAccessInfo: {}
            }
        ],
        keccak: []
    } as Parameters<typeof tracerResultParserV07>[1]
}

const parseV06 = (value: Hex) =>
    tracerResultParserV06(
        { sender } as Parameters<typeof tracerResultParserV06>[0],
        trace(
            value,
            toFunctionSelector(
                "validateUserOp((address,uint256,bytes,bytes,uint256,uint256,uint256,uint256,uint256,bytes,bytes),bytes32,uint256)"
            )
        ) as Parameters<typeof tracerResultParserV06>[1],
        {} as Parameters<typeof tracerResultParserV06>[2],
        entryPoint
    )
const parseV07 = (value: Hex) =>
    tracerResultParserV07(
        { sender } as Parameters<typeof tracerResultParserV07>[0],
        trace(
            value,
            toFunctionSelector(
                "validateUserOp((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes),bytes32,uint256)"
            )
        ),
        {} as Parameters<typeof tracerResultParserV07>[2],
        entryPoint
    )

describe.each([
    ["v0.6", parseV06],
    ["v0.7", parseV07]
])("%s validation call value", (_, parse) => {
    it("accepts an empty hex value like an explicit zero", () => {
        expect(parse("0x")).toEqual(parse("0x0"))
    })

    it("still rejects a nonzero value", () => {
        expect(() => parse("0x1")).toThrow("CALL with value")
    })
})
