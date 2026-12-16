import type { UserOpInfo } from "@alto/types"
import type { Address, Hex } from "viem"
import { describe, expect, it } from "vitest"
import { getAuthorizationList } from "./utils"

const senderA: Address = "0x00000000000000000000000000000000000000a1"
const senderB: Address = "0x00000000000000000000000000000000000000b2"

const makeUserOpInfo = ({
    sender,
    delegate,
    nonce
}: {
    sender: Address
    delegate: Address
    nonce: number
}): UserOpInfo =>
    ({
        userOp: {
            sender,
            eip7702Auth: {
                address: delegate,
                chainId: 1,
                nonce,
                r: "0x01" as Hex,
                s: "0x02" as Hex,
                v: 27n,
                yParity: 0
            }
        }
    }) as unknown as UserOpInfo

describe("getAuthorizationList", () => {
    it("keeps one entry per 7702 sender", () => {
        const delegate1: Address = "0x00000000000000000000000000000000000000d1"
        const delegate2: Address = "0x00000000000000000000000000000000000000d2"

        const list = getAuthorizationList([
            makeUserOpInfo({ sender: senderA, delegate: delegate1, nonce: 1 }),
            makeUserOpInfo({ sender: senderA, delegate: delegate2, nonce: 2 }),
            makeUserOpInfo({ sender: senderB, delegate: delegate2, nonce: 3 })
        ])

        expect(list).toHaveLength(2)
        expect(list?.[0].address).toBe(delegate1)
        expect(list?.[0].nonce).toBe(1)
        expect(list?.[1].nonce).toBe(3)
    })
})
