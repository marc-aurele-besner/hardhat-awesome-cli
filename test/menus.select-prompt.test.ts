import { expect } from 'chai'
import fs from 'fs'
import inquirer, { createPromptModule } from 'inquirer'
import os from 'os'
import path from 'path'
import { PassThrough } from 'stream'

import { serveCustomCommandManager } from '../src/menus/customCommands.ts'
import { serveFileListSelector } from '../src/menus/fileSelector.ts'
import type { IFileList, IInquirerListField } from '../src/types.ts'

/**
 * Runtime coverage for the `list` -> `select` prompt migration.
 *
 * `inquirer` v14 dropped the `list` prompt (v15 and v16 keep it dropped), so
 * every `type: 'list'` question in `src/menus/` started throwing
 * `UnknownPromptTypeError` at runtime. The unit tests never caught it
 * because they stub `inquirer.prompt` outright, and the CI smoke test only
 * asserts that the `cli` task loads.
 *
 * This file closes that gap by driving the **real** prompt library: the
 * inquirer prompt module is pointed at a pair of in-memory streams and the
 * keystrokes are replayed into the input side, so the actual `select` prompt
 * renders, resolves and hands its answer back to the menu code.
 *
 * It also pins the two invariants that made the migration safe:
 *   - `select` resolves with the choice's `value` (a plain string), which is
 *     exactly what the menu code compares its answers against;
 *   - no `type: 'list'` question may creep back into `src/`.
 */

/**
 * Repository root, captured before any test chdirs into a fixture.
 */
const repoRoot = process.cwd()

/**
 * Replays keystrokes into the real inquirer prompt library.
 *
 * Each queued script belongs to one `inquirer.prompt(...)` call. A script is
 * either a single keystroke string or an ordered list of strings, in which
 * case they are replayed one after the other with a small delay — that is
 * what a multi-question prompt (an `input` batch, for instance) needs.
 */
class RealPromptDriver {
    private readonly input = new PassThrough()
    private readonly output = new PassThrough()
    private readonly promptModule: any
    private readonly scripts: (string | string[])[] = []
    private readonly originalPrompt = inquirer.prompt
    private readonly timers: NodeJS.Timeout[] = []
    private rendered = ''

    constructor() {
        // Drain the rendered output so the prompt never blocks on a full
        // buffer, and keep the keypress decoder attached to the input.
        this.output.on('data', (chunk: Buffer) => {
            this.rendered += chunk.toString('utf8')
        })
        this.promptModule = createPromptModule({ input: this.input, output: this.output })
    }

    /** Everything the prompt rendered so far. */
    renderedOutput(): string {
        return this.rendered
    }

    /** Queue the keystrokes replayed into the next `inquirer.prompt` call. */
    queue(keystrokes: string | string[]): void {
        this.scripts.push(keystrokes)
    }

    /** Swap the real prompt library in for the stubbed one. */
    install(): void {
        ;(inquirer as any).prompt = (questions: any) => {
            const script = this.scripts.shift() ?? ''
            const chunks = Array.isArray(script) ? script : [script]
            const promise = this.promptModule(questions)
            this.replay(chunks)
            return promise
        }
    }

    /** Put the original `inquirer.prompt` back and drop pending keystrokes. */
    restore(): void {
        ;(inquirer as any).prompt = this.originalPrompt
        for (const timer of this.timers) clearTimeout(timer)
        this.timers.length = 0
    }

    private replay(chunks: string[]): void {
        let index = 0
        const replayNext = (): void => {
            if (index >= chunks.length) return
            const chunk = chunks[index++]
            this.input.write(chunk)
            if (index < chunks.length) this.schedule(replayNext)
        }
        this.schedule(replayNext)
    }

    /**
     * Give the prompt a beat to render before the keystrokes land. The delay
     * is what makes the multi-question batch work: each question builds its
     * own readline interface, and the keystrokes for the next question have
     * to arrive after that interface is listening.
     */
    private schedule(fn: () => void): void {
        this.timers.push(setTimeout(fn, 120))
    }
}

/** Every `.ts` file under `src/`, so the static guard can scan them all. */
const sourceFiles = (): string[] => {
    // Resolved from the module load-time cwd: the tests below chdir into a
    // temporary fixture, so `process.cwd()` is not the repository anymore.
    const root = path.resolve(repoRoot, 'src')
    const files: string[] = []
    const walk = (directory: string): void => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const full = path.join(directory, entry.name)
            if (entry.isDirectory()) walk(full)
            else if (entry.name.endsWith('.ts')) files.push(full)
        }
    }
    walk(root)
    return files
}

describe('menus/select prompt', function () {
    const initialCwd = process.cwd()
    let fixtureDirectory: string
    let settingsFile: string
    let driver: RealPromptDriver
    let originalNoPause: string | undefined

    beforeEach(function () {
        fixtureDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'hardhat-awesome-cli-select-'))
        settingsFile = path.join(fixtureDirectory, 'hardhat-awesome-cli.json')
        process.chdir(fixtureDirectory)
        originalNoPause = process.env.AWESOME_CLI_NO_PAUSE
        process.env.AWESOME_CLI_NO_PAUSE = '1'
        driver = new RealPromptDriver()
    })

    afterEach(function () {
        driver.restore()
        process.chdir(initialCwd)
        fs.rmSync(fixtureDirectory, { recursive: true, force: true })
        if (originalNoPause === undefined) delete process.env.AWESOME_CLI_NO_PAUSE
        else process.env.AWESOME_CLI_NO_PAUSE = originalNoPause
    })

    it('Does not register a "list" prompt in the installed inquirer', function () {
        // The whole migration exists because of this: `list` was removed in
        // inquirer v14 and asking for it throws at runtime.
        expect(Object.keys(inquirer.prompt.prompts)).to.not.include('list')
        expect(Object.keys(inquirer.prompt.prompts)).to.include('select')
    })

    it('Asks no "list" question anywhere in src/', function () {
        const offenders: string[] = []
        for (const file of sourceFiles()) {
            const content = fs.readFileSync(file, 'utf8')
            if (/type:\s*['"]list['"]/.test(content)) offenders.push(path.relative(initialCwd, file))
        }
        expect(offenders, "a `type: 'list'` question was reintroduced").to.deep.equal([])
    })

    it('Resolves the picked file through the real prompt library', async function () {
        driver.queue('\n')
        driver.install()

        const file: IFileList = { name: 'example.test.ts', type: 'file', filePath: 'example.test.ts' }
        const selected = await serveFileListSelector('Select a test', async () => [file])

        expect(selected).to.deep.equal(file)
    })

    it('Keeps the main-menu entries that carry a disabled reason selectable', async function () {
        // The top-level menu builds its choices from `IInquirerListField`
        // objects — `{ name, disabled }` with no `value`. `select` has to
        // resolve those to the entry's name, and the disabled entries must
        // stay unselectable while still being shown with their reason.
        const entries: IInquirerListField[] = [
            { name: 'Run tests', disabled: "We can't run tests without a test/ directory" },
            { name: 'Run scripts' }
        ]
        driver.queue('\n')
        driver.install()

        const answers = await (inquirer as any).prompt([
            { type: 'select', name: 'action', message: 'm', choices: entries }
        ])

        expect(answers.action).to.equal('Run scripts')
        expect(driver.renderedOutput()).to.include("We can't run tests without a test/ directory")
    })

    it('Stores the default command kind when the user accepts it', async function () {
        // The `kind` question is the only one that uses `{ name, value }`
        // choices and a `default`. The real `select` prompt has to resolve
        // it to the `value` ('shell'), not to the visible label.
        driver.queue('\n')
        driver.queue(['demo\n', '\n', '\n', 'echo demo\n'])
        driver.install()

        await serveCustomCommandManager()

        const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
        expect(settings.customCommands).to.deep.equal([{ name: 'demo', kind: 'shell', command: 'echo demo' }])
    })

    it('Stores the picked command kind when the user moves to the second choice', async function () {
        driver.queue('\n')
        driver.queue(['demo\n', '\n', '\x1b[B\n', 'echo demo\n'])
        driver.install()

        await serveCustomCommandManager()

        const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
        expect(settings.customCommands).to.deep.equal([{ name: 'demo', kind: 'hardhat', command: 'echo demo' }])
    })

    it('Removes the custom command the user picks from the list', async function () {
        fs.writeFileSync(
            settingsFile,
            JSON.stringify({
                customCommands: [
                    { name: 'demo', kind: 'shell', command: 'echo demo' },
                    { name: 'migrate', kind: 'hardhat', command: 'cli --addCustomChain' }
                ]
            })
        )
        // Two separate prompts: "Remove a custom command", then the command.
        driver.queue('\x1b[B\n')
        driver.queue('\n')
        driver.install()

        await serveCustomCommandManager()

        const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
        expect(settings.customCommands).to.deep.equal([
            { name: 'migrate', kind: 'hardhat', command: 'cli --addCustomChain' }
        ])
    })
})
