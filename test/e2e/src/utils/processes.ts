import { createServer } from "node:net"
import { fileURLToPath } from "node:url"
import { execa } from "execa"

const testDirectory = fileURLToPath(new URL("../..", import.meta.url))

export async function getPort(): Promise<number> {
    const server = createServer()
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject)
        server.listen(0, "127.0.0.1", resolve)
    })
    const address = server.address()
    if (!address || typeof address === "string") {
        throw new Error("Unable to allocate test port")
    }
    await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
    })
    return address.port
}

// Keep developer credentials, remote storage and telemetry out of local tests.
const localEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    DOTENV_CONFIG_PATH: "/dev/null",
    FOUNDRY_DISABLE_NIGHTLY_WARNING: "1",
    NO_COLOR: "1"
}

export async function startProcess({
    command,
    args,
    readyMessage,
    env = {},
    onOutput
}: {
    command: string
    args: string[]
    readyMessage: string
    env?: Record<string, string>
    onOutput?: (chunk: string) => void
}) {
    const child = execa(command, args, {
        cwd: testDirectory,
        env: { ...localEnv, ...env },
        extendEnv: false,
        reject: false,
        forceKillAfterDelay: 5_000,
        buffer: false
    })
    const stop = async () => {
        child.kill("SIGTERM")
        await child
    }
    let output = ""
    try {
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error(`${command} startup timed out:\n${output}`))
            }, 60_000)
            const onData = (data: Buffer) => {
                onOutput?.(data.toString())
                output = (output + data.toString()).slice(-16_000)
                if (output.includes(readyMessage)) {
                    clearTimeout(timer)
                    resolve()
                }
            }
            child.stdout?.on("data", onData)
            child.stderr?.on("data", onData)
            child.once("error", (error) => {
                clearTimeout(timer)
                reject(error)
            })
            child.once("exit", (code, signal) => {
                clearTimeout(timer)
                reject(
                    new Error(
                        `${command} exited (${code ?? signal}):\n${output}`
                    )
                )
            })
        })
    } catch (error) {
        await stop()
        throw error
    }
    return stop
}
