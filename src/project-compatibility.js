/**
 * "Check project compatibility": reads a WaveMaker React Native project (pom.xml + ui-build.js) and checks this
 * machine's toolchain (wm-reactnative-cli, Node, JDK, Xcode) against what that project's platform version needs.
 *
 * Entry point: checkProjectCompatibility(projectDir, { interactive }). Results are printed one by one as each check
 * finishes; when something is not compatible and the terminal is interactive, the user picks what to do next.
 */
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const readline = require('readline');
const chalk = require('chalk');
const execa = require('execa');
const semver = require('semver');

const pkg = require('../package.json');
const { SCOPES, UI_BUILD_FILE, readDeclaredScope } = require('./wm-scope');
const { VERSIONS } = require('./requirements');
const { fetchDistTags, upgradeTo, REQUIRED_DIST_TAG } = require('./required-version');
const { askChoice } = require('./ask');

const PASS = 'pass';
const WARN = 'warn';
const FAIL = 'fail';
const SKIP = 'skip';

const ICONS = {
    [PASS]: chalk.green('✔'),
    [WARN]: chalk.yellow('!'),
    [FAIL]: chalk.red('✖'),
    [SKIP]: chalk.dim('-')
};

const LABEL_WIDTH = 20;

// Native toolchain each Expo SDK needs. The first entry whose `sdk` is <= the project's SDK applies.
// SDK 56/57: Xcode 26.4+ and JDK 17 (docs.expo.dev, checked for Expo 57 / RN 0.86).
// SDK 54/55: Xcode 16.1+ and JDK 17 (SDK 55's own minimum was not separately verified).
const EXPO_TOOLCHAIN = [
    { sdk: 56, xcode: '26.4.0', jdk: 17 },
    { sdk: 54, xcode: '16.1.0', jdk: 17 },
    { sdk: 0, xcode: '15.0.0', jdk: 17 }
];

// Folders where the CLI writes the generated app for a synced project; their package.json pins the Expo version.
const GENERATED_APP_DIRS = ['generated-expo-app', 'generated-rn-web-app', 'generated-expo-web-app'];
const CODEGEN_TEMPLATE_PACKAGE_JSON = 'src/templates/project/package.json';

function toolchainFor(expoVersion) {
    const sdk = expoVersion ? semver.major(expoVersion) : 0;
    return EXPO_TOOLCHAIN.find(t => sdk >= t.sdk);
}

// ----------------------------------------------------------------------------------------------------------------
// Reading the project
// ----------------------------------------------------------------------------------------------------------------

function readFileIfExists(file) {
    return fs.existsSync(file) ? fs.readFileSync(file, { encoding: 'utf-8' }) : null;
}

function readRuntimeVersion(projectDir) {
    const pom = readFileIfExists(path.join(projectDir, 'pom.xml'));
    const match = pom && pom.match(/<wavemaker.app.runtime.ui.version>(.*?)<\/wavemaker.app.runtime.ui.version>/);
    return match ? match[1].trim() : null;
}

// ui-build.js restricts Node to [nodeMinVersion, nodeMaxVersion) - the same rule Studio's build enforces.
function readNodeRange(projectDir) {
    const uiBuild = readFileIfExists(path.join(projectDir, UI_BUILD_FILE));
    if (!uiBuild) {
        return null;
    }
    const min = (uiBuild.match(/nodeMinVersion\s*=\s*['"]([\d.]+)['"]/) || [])[1];
    const max = (uiBuild.match(/nodeMaxVersion\s*=\s*['"]([\d.]+)['"]/) || [])[1];
    return min ? { min, max: max || null } : null;
}

function describeNodeRange(range) {
    if (!range.max) {
        return `${range.min} or newer`;
    }
    // "22.22.999999" is ui-build.js's way of saying "any 22.22.x"
    const anyPatch = range.max.match(/^(\d+\.\d+)\.9{3,}$/);
    return anyPatch ? `${anyPatch[1]}.x (${range.min} or newer)` : `>= ${range.min} and < ${range.max}`;
}

function expoFromPackageJson(file) {
    try {
        const json = fs.readJSONSync(file);
        const version = semver.coerce(json.dependencies && json.dependencies.expo);
        return version ? version.version : null;
    } catch (e) {
        return null;
    }
}

/**
 * Expo version the project builds with. Tries, in order:
 *  1. the generated app from an earlier sync / run (target/generated-*),
 *  2. rn-codegen already installed under target/codegen,
 *  3. the published rn-codegen for this runtime version (npm pack into a temp folder, ~8 MB).
 * Resolves with { version, source } or null.
 */
async function findExpoVersion(projectDir, scope, runtimeVersion, onProgress) {
    for (const dir of GENERATED_APP_DIRS) {
        const version = expoFromPackageJson(path.join(projectDir, 'target', dir, 'package.json'));
        if (version) {
            return { version, source: `target/${dir}` };
        }
    }
    const installed = path.join(projectDir, 'target/codegen/node_modules', scope, 'rn-codegen', CODEGEN_TEMPLATE_PACKAGE_JSON);
    const installedVersion = expoFromPackageJson(installed);
    if (installedVersion) {
        return { version: installedVersion, source: `${scope}/rn-codegen (target/codegen)` };
    }
    if (!runtimeVersion) {
        return null;
    }
    const spec = `${scope}/rn-codegen@${runtimeVersion}`;
    onProgress && onProgress(`downloading ${spec}`);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-rn-check-'));
    try {
        const { stdout } = await execa('npm', ['pack', spec, '--silent'], { cwd: tmp });
        const tgz = path.join(tmp, stdout.trim().split('\n').pop());
        await execa('tar', ['-xzf', tgz, '-C', tmp, `package/${CODEGEN_TEMPLATE_PACKAGE_JSON}`]);
        const version = expoFromPackageJson(path.join(tmp, 'package', CODEGEN_TEMPLATE_PACKAGE_JSON));
        return version ? { version, source: spec } : null;
    } catch (e) {
        return null;
    } finally {
        fs.removeSync(tmp);
    }
}

// ----------------------------------------------------------------------------------------------------------------
// Machine checks. Each returns { status, value, detail?, fix?: string[], action? }.
// ----------------------------------------------------------------------------------------------------------------

async function run(cmd, args) {
    try {
        const res = await execa(cmd, args, { reject: false, timeout: 15000 });
        return res.exitCode === 0 ? `${res.stdout}\n${res.stderr}` : null;
    } catch (e) {
        return null;
    }
}

async function checkCli() {
    const tags = await fetchDistTags();
    const installCmd = v => `npm install -g ${pkg.name}@${v}`;
    if (!tags) {
        return { status: SKIP, value: pkg.version, detail: 'could not reach npm to compare' };
    }
    const required = semver.valid(tags[REQUIRED_DIST_TAG]);
    const latest = semver.valid(tags.latest);
    if (required && semver.lt(pkg.version, required)) {
        return {
            status: FAIL, value: pkg.version, detail: `${required} is required`,
            fix: [`Run: ${installCmd(required)}`], action: { label: `Upgrade wm-reactnative-cli to ${required}`, version: required }
        };
    }
    if (latest && semver.lt(pkg.version, latest)) {
        return {
            status: WARN, value: pkg.version, detail: `${latest} is available`,
            fix: [`Run: ${installCmd(latest)}`], action: { label: `Upgrade wm-reactnative-cli to ${latest}`, version: latest }
        };
    }
    return { status: PASS, value: pkg.version, detail: 'up to date' };
}

function checkNode(range) {
    const current = process.versions.node;
    if (!range) {
        const ok = semver.gte(current, VERSIONS.NODE);
        return {
            status: ok ? PASS : FAIL, value: current,
            detail: `${UI_BUILD_FILE} has no Node rule; the CLI needs ${VERSIONS.NODE} or newer`,
            fix: ok ? null : nodeFix(VERSIONS.NODE)
        };
    }
    const ok = semver.gte(current, range.min) && (!range.max || semver.lt(current, range.max));
    return {
        status: ok ? PASS : FAIL, value: current,
        detail: `project needs ${describeNodeRange(range)}`,
        fix: ok ? null : nodeFix(range.min)
    };
}

function nodeFix(version) {
    if (process.env.NVM_DIR) {
        return [`Run: nvm install ${version} && nvm use ${version}`, 'then run wm-reactnative again in that terminal.'];
    }
    return [`Install Node ${version}: https://nodejs.org/download/release/v${version}/`];
}

async function checkJdk(toolchain) {
    const required = toolchain.jdk;
    const out = await run('java', ['-version']);
    const raw = out && (out.match(/version "([^"]+)"/) || [])[1];
    const fix = await jdkFix(required);
    if (!raw) {
        return { status: FAIL, value: 'not found', detail: `Android builds need JDK ${required}`, fix };
    }
    // "1.8.0_392" is Java 8, "17.0.18" is Java 17
    const parts = raw.split(/[._+-]/).map(Number);
    const major = parts[0] === 1 ? parts[1] : parts[0];
    if (major < required) {
        return { status: FAIL, value: raw, detail: `Android builds need JDK ${required}`, fix };
    }
    if (!process.env.JAVA_HOME) {
        return { status: WARN, value: raw, detail: 'JAVA_HOME is not set', fix };
    }
    if (major > required) {
        return { status: WARN, value: raw, detail: `Expo Android builds are tested with JDK ${required}`, fix };
    }
    return { status: PASS, value: raw, detail: `Android builds need JDK ${required}` };
}

async function jdkFix(required) {
    if (process.platform === 'darwin') {
        const home = await run('/usr/libexec/java_home', ['-v', String(required)]);
        if (home) {
            return [`JDK ${required} is installed. Run: export JAVA_HOME=$(/usr/libexec/java_home -v ${required})`,
                'Add that line to ~/.zshrc to keep it.'];
        }
        return [`Run: brew install --cask zulu@${required}`,
            `then: export JAVA_HOME=$(/usr/libexec/java_home -v ${required})`];
    }
    return [`Install JDK ${required} (for example Eclipse Temurin ${required}: https://adoptium.net/)`,
        'and set JAVA_HOME to its folder.'];
}

async function checkXcode(toolchain) {
    if (process.platform !== 'darwin') {
        return { status: SKIP, value: 'n/a', detail: 'iOS builds need macOS' };
    }
    const required = toolchain.xcode;
    const fix = [`Install Xcode ${semver.major(required)}.${semver.minor(required)} or newer from the App Store`,
        'or https://developer.apple.com/download/applications/,',
        'then run: sudo xcode-select -s /Applications/Xcode.app'];
    const out = await run('xcodebuild', ['-version']);
    const raw = out && (out.match(/Xcode\s+([\d.]+)/) || [])[1];
    if (!raw) {
        return { status: FAIL, value: 'not found', detail: `iOS builds need Xcode ${required.replace(/\.0$/, '')}+ (only Command Line Tools?)`, fix };
    }
    const ok = semver.gte(semver.coerce(raw), required);
    return { status: ok ? PASS : FAIL, value: raw, detail: `iOS builds need Xcode ${required.replace(/\.0$/, '')}+`, fix: ok ? null : fix };
}

// ----------------------------------------------------------------------------------------------------------------
// Output
// ----------------------------------------------------------------------------------------------------------------

const live = () => !!process.stdout.isTTY;

// Shows "… Checking X" while a check runs, then replaces that line with the result.
async function step(label, fn) {
    const name = label.padEnd(LABEL_WIDTH);
    const pending = note => `  ${chalk.dim('…')} ${name}${chalk.dim(note || 'checking')}`;
    if (live()) {
        process.stdout.write(pending());
    }
    const result = await fn(note => {
        if (live()) {
            readline.clearLine(process.stdout, 0);
            readline.cursorTo(process.stdout, 0);
            process.stdout.write(pending(note));
        }
    });
    if (live()) {
        readline.clearLine(process.stdout, 0);
        readline.cursorTo(process.stdout, 0);
    }
    const detail = result.detail ? chalk.dim(`  ${result.detail}`) : '';
    console.log(`  ${ICONS[result.status]} ${name}${result.value}${detail}`);
    return { label, ...result };
}

// ----------------------------------------------------------------------------------------------------------------
// Main flow
// ----------------------------------------------------------------------------------------------------------------

function isProjectDir(dir) {
    return !!dir && fs.existsSync(path.join(dir, 'pom.xml'));
}

async function runChecks(projectDir) {
    console.log(`\n${chalk.bold('Project')} ${path.basename(projectDir)} ${chalk.dim(projectDir)}\n`);
    const results = [];

    const declaredScope = readDeclaredScope(projectDir);
    const scope = declaredScope || SCOPES.CLASSIC;
    results.push(await step('Project type', async () => ({
        status: declaredScope ? PASS : WARN,
        value: scope === SCOPES.AI ? 'AI' : 'Classic',
        detail: declaredScope ? `${scope} (${UI_BUILD_FILE})` : `no NPM_PACKAGE_SCOPE in ${UI_BUILD_FILE}, assuming ${scope}`
    })));

    const runtimeVersion = readRuntimeVersion(projectDir);
    results.push(await step('Platform version', async () => runtimeVersion
        ? { status: PASS, value: runtimeVersion, detail: 'pom.xml' }
        : { status: FAIL, value: 'not found', detail: 'no wavemaker.app.runtime.ui.version in pom.xml' }));

    let expo = null;
    results.push(await step('Expo SDK', async progress => {
        expo = await findExpoVersion(projectDir, scope, runtimeVersion, progress);
        return expo
            ? { status: PASS, value: expo.version, detail: expo.source }
            : { status: WARN, value: 'unknown', detail: 'could not read it; using the newest toolchain rules' };
    }));
    const toolchain = expo ? toolchainFor(expo.version) : EXPO_TOOLCHAIN[0];

    results.push(await step('wm-reactnative-cli', () => checkCli()));
    results.push(await step('Node', async () => checkNode(readNodeRange(projectDir))));
    results.push(await step('JDK (Android)', () => checkJdk(toolchain)));
    results.push(await step('Xcode (iOS)', () => checkXcode(toolchain)));
    return results;
}

function printSummary(results) {
    const failed = results.filter(r => r.status === FAIL).length;
    const warned = results.filter(r => r.status === WARN).length;
    console.log('');
    if (!failed && !warned) {
        console.log(chalk.green('✔ This machine is ready for the project.'));
    } else {
        const parts = [failed && chalk.red(`${failed} not compatible`), warned && chalk.yellow(`${warned} warning${warned > 1 ? 's' : ''}`)];
        console.log(parts.filter(Boolean).join(', '));
    }
}

function printFixes(results) {
    results.filter(r => r.fix && r.fix.length).forEach(r => {
        console.log(`\n${ICONS[r.status]} ${chalk.bold(r.label)}`);
        r.fix.forEach(line => console.log(`    ${line.replace(/^Run: (.*)$/, (m, cmd) => `Run: ${chalk.cyan(cmd)}`)}`));
    });
    console.log('');
}

/**
 * Runs the checks for projectDir and, when interactive and something needs attention, loops on a numbered menu:
 * show fixes / upgrade the CLI / check again / exit. Resolves with true when nothing failed.
 */
async function checkProjectCompatibility(projectDir, { interactive } = {}) {
    projectDir = path.resolve(projectDir);
    if (!isProjectDir(projectDir)) {
        console.error(chalk.red(`✖ ${projectDir} is not a WaveMaker project folder (no pom.xml).`));
        process.exitCode = 1;
        return false;
    }
    for (;;) {
        const results = await runChecks(projectDir);
        printSummary(results);
        const failed = results.some(r => r.status === FAIL);
        const needsAttention = results.filter(r => r.status === FAIL || r.status === WARN);
        if (!interactive || !needsAttention.length) {
            if (needsAttention.length) {
                printFixes(needsAttention);
            }
            process.exitCode = failed ? 1 : process.exitCode;
            return !failed;
        }

        const cliAction = (results.find(r => r.action) || {}).action;
        const choices = [
            { id: 'fix', label: 'Show how to fix them' },
            ...(cliAction ? [{ id: 'upgrade', label: cliAction.label }] : []),
            { id: 'again', label: 'Check again', hint: 'after fixing something in another terminal' },
            { id: 'exit', label: 'Exit' }
        ];
        for (;;) {
            const picked = await askChoice('What would you like to do?', choices);
            const id = picked === null ? 'exit' : choices[picked].id;
            if (id === 'fix') {
                printFixes(needsAttention);
                continue;
            }
            if (id === 'upgrade') {
                if (await upgradeTo(cliAction.version)) {
                    console.log(`${chalk.green('✔')} Upgraded to ${cliAction.version}`);
                    console.log('  Run wm-reactnative --help again to check with the new version.');
                    return !failed;
                }
                continue;
            }
            if (id === 'again') {
                break;
            }
            process.exitCode = failed ? 1 : process.exitCode;
            return !failed;
        }
    }
}

/**
 * Projects synced by the CLI (~/.wm-reactnative-cli/wm-projects/*), newest first.
 */
function listSyncedProjects() {
    const root = path.join(global.rootDir || path.join(os.homedir(), '.wm-reactnative-cli'), 'wm-projects');
    if (!fs.existsSync(root)) {
        return [];
    }
    return fs.readdirSync(root)
        .map(name => path.join(root, name))
        .filter(isProjectDir)
        .map(dir => ({ dir, mtime: fs.statSync(dir).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
        .map(p => p.dir);
}

module.exports = {
    checkProjectCompatibility,
    listSyncedProjects,
    isProjectDir
};
