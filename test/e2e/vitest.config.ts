import { join, resolve } from "node:path"
import { defineConfig } from "vitest/config"

export default defineConfig({
    resolve: {
        // Mirror the @alto/* aliases from src/vitest.config.ts, so a test can
        // import src code.
        alias: {
            "@alto/cli": resolve(__dirname, "../../src/cli"),
            "@alto/executor": resolve(__dirname, "../../src/executor"),
            "@alto/mempool": resolve(__dirname, "../../src/mempool"),
            "@alto/rpc": resolve(__dirname, "../../src/rpc"),
            "@alto/types": resolve(__dirname, "../../src/types"),
            "@alto/utils": resolve(__dirname, "../../src/utils"),
            "@alto/handlers": resolve(__dirname, "../../src/handlers"),
            "@alto/store": resolve(__dirname, "../../src/store"),
            "@alto/receiptCache": resolve(__dirname, "../../src/receiptCache")
        }
    },
    test: {
        coverage: {
            all: false,
            provider: "v8",
            reporter: process.env.CI ? ["lcov"] : ["text", "json", "html"],
            exclude: [
                "**/errors/utils.ts",
                "**/_cjs/**",
                "**/_esm/**",
                "**/_types/**"
            ]
        },
        sequence: {
            concurrent: false
        },
        fileParallelism: false,
        globalSetup: join(__dirname, "./setup.ts"),
        environment: "node",
        testTimeout: 60_000,
        hookTimeout: 45_000
        // setupFiles: [join(__dirname, "./setup.ts")],
        // globalSetup: [join(__dirname, "./globalSetup.ts")]
    }
})
