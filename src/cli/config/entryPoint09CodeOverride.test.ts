import { describe, expect, it } from "vitest"
import { entryPoint09CodeOverrideIssue } from "./bundler"

const entryPoint07 = "0x0000000071727De22E5E9d8BAf0edAc6f37da032"
const entryPoint08 = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108"
const entryPoint09 = "0x433709aEf6a2dC8a1E4C8d1F6dD3a1b3D3D3D3D3"

describe("EntryPoint 0.9 requires code-override-support", () => {
    it("names both settings when 0.9 is configured without code override", () => {
        const issue = entryPoint09CodeOverrideIssue({
            entrypoints: [entryPoint07, entryPoint09],
            codeOverrideSupport: false
        })

        expect(issue).toContain("EntryPoint 0.9")
        expect(issue).toContain("entrypoints")
        expect(issue).toContain(entryPoint09)
        expect(issue).toContain("code-override-support")
    })

    it("accepts 0.9 with code override", () => {
        expect(
            entryPoint09CodeOverrideIssue({
                entrypoints: [entryPoint09],
                codeOverrideSupport: true
            })
        ).toBeNull()
    })

    it("accepts 0.6 to 0.8 without code override", () => {
        expect(
            entryPoint09CodeOverrideIssue({
                entrypoints: [
                    "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789",
                    entryPoint07,
                    entryPoint08
                ],
                codeOverrideSupport: false
            })
        ).toBeNull()
    })
})
