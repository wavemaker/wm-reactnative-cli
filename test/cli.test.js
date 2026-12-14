const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-cli-test-'));
const [MAJOR, MINOR] = process.versions.node.split('.').map(Number);
const NO_SH = process.platform === 'win32' && 'needs a POSIX shell for the fake npm';
const NO_ZIP = spawnSync('zip', ['-v']).status !== 0 && 'zip not installed';
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const NPM_E404 = `echo '{"error":{"code":"E404","summary":"Not found"}}'; exit 1`;
const NPM_OFFLINE = `echo '{"error":{"code":"ECONNREFUSED","summary":"connect ECONNREFUSED 127.0.0.1:9"}}'; exit 1`;

test.after(() => fs.removeSync(tmp));

function fakeNpm(body) {
    const dir = fs.mkdtempSync(path.join(tmp, 'npm-'));
    const log = path.join(dir, 'calls.log');
    fs.writeFileSync(path.join(dir, 'npm'), `#!/bin/sh\necho "$*" >> "${log}"\n${body}\n`, { mode: 0o755 });
    return { dir, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').trim().split('\n') : []) };
}

function project({ scope = '@wavemaker', min, max, version = '11.16.1-rc.270', expo = '54.0.0' } = {}) {
    const dir = fs.mkdtempSync(path.join(tmp, 'project-'));
    fs.writeFileSync(path.join(dir, 'pom.xml'),
        `<project><properties><wavemaker.app.runtime.ui.version>${version}</wavemaker.app.runtime.ui.version></properties></project>`);
    fs.writeFileSync(path.join(dir, 'ui-build.js'), [
        scope && `const NPM_PACKAGE_SCOPE = '${scope}';`,
        min && `const nodeMinVersion = '${min}';`,
        max && `const nodeMaxVersion = '${max}';`
    ].filter(Boolean).join('\n') + '\n');
    if (expo) {
        fs.outputJsonSync(path.join(dir, 'target/generated-rn-web-app/package.json'), { dependencies: { expo: `~${expo}` } });
    }
    return dir;
}

function zipOf(dir) {
    const zip = path.join(dir, 'project.zip');
    spawnSync('zip', ['-q', zip, 'pom.xml', 'ui-build.js'], { cwd: dir });
    return zip;
}

function run({ args, script, npm, answers = [] }) {
    const env = {
        ...process.env, WM_CLI_TELEMETRY: 'off', NO_UPDATE_NOTIFIER: '1', FORCE_COLOR: '0',
        https_proxy: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9',
        PATH: npm ? `${npm.dir}${path.delimiter}${process.env.PATH}` : process.env.PATH
    };
    const child = spawn(process.execPath, script ? ['-e', script] : [path.join(ROOT, 'index.js'), ...args], { cwd: tmp, env });
    const pending = [...answers];
    const watchdog = setTimeout(() => child.kill(), 60000);
    let out = '';
    let err = '';
    child.stdout.on('data', data => {
        out += String(data).replace(ANSI, '');
        if (/^\? .* $/.test(out.slice(out.lastIndexOf('\n') + 1))) {
            const answer = pending.shift();
            if (answer !== undefined) {
                child.stdin.write(`${typeof answer === 'function' ? answer(out) : answer}\n`);
            }
            if (!pending.length) {
                child.stdin.end();
            }
        }
    });
    child.stderr.on('data', data => {
        err += data;
    });
    return new Promise(resolve => child.on('close', code => {
        clearTimeout(watchdog);
        resolve({ code, out: out + err });
    }));
}

function withRoot(code) {
    return `global.rootDir = ${JSON.stringify(fs.mkdtempSync(path.join(tmp, 'home-')))}; ${code}`;
}

function menu(answers) {
    return run({ answers, script: withRoot(`require(${JSON.stringify(path.join(ROOT, 'src/cli-menu'))}).showMenu({ showHelp: () => console.log('FULL HELP') });`) });
}

function updateInteractively(zip, npm, answers) {
    return run({ npm, answers, script: withRoot(`require(${JSON.stringify(path.join(ROOT, 'src/project-update'))}).updateProjectZip(${JSON.stringify(zip)}, { interactive: true });`) });
}

function nodeRow(out) {
    return out.split('\n').find(line => /^\s+\S\s+Node\s/.test(line)) || '';
}

const optionNumber = label => out => out.match(new RegExp(`(\\d+)\\) ${label}`, 'g')).pop().split(')')[0];

test('check: Node inside the project range passes', async () => {
    const { out } = await run({ args: ['check', project({ min: `${MAJOR}.${MINOR}.0`, max: `${MAJOR}.${MINOR}.999999` })] });
    assert.match(nodeRow(out), new RegExp(`✔ Node .* project needs ${MAJOR}\\.${MINOR}\\.x \\(${MAJOR}\\.${MINOR}\\.0 or newer\\)`));
});

test('check: Node below the project range fails the command', async () => {
    const { code, out } = await run({ args: ['check', project({ min: `${MAJOR}.${MINOR + 1}.0`, max: `${MAJOR}.${MINOR + 1}.999999` })] });
    assert.match(nodeRow(out), new RegExp(`✖ Node .* project needs ${MAJOR}\\.${MINOR + 1}\\.x`));
    assert.strictEqual(code, 1);
});

test('check: a range across minors names both ends', async () => {
    const { out } = await run({ args: ['check', project({ min: `${MAJOR}.0.0`, max: `${MAJOR}.${MINOR + 1}.999999` })] });
    assert.match(nodeRow(out), new RegExp(`✔ Node .* project needs ${MAJOR}\\.0\\.0 to ${MAJOR}\\.${MINOR + 1}\\.x$`));
});

test('check: the max is exclusive', async () => {
    const { out } = await run({ args: ['check', project({ min: `${MAJOR}.0.0`, max: process.versions.node })] });
    assert.match(nodeRow(out), new RegExp(`✖ Node .* project needs >= ${MAJOR}\\.0\\.0 and < ${process.versions.node.replace(/\./g, '\\.')}$`));
});

test('check: a one-part min is read like ui-build.js reads it', async () => {
    const { out } = await run({ args: ['check', project({ min: `${MAJOR}` })] });
    assert.match(nodeRow(out), new RegExp(`✔ Node .* project needs ${MAJOR}\\.0\\.0 or newer$`));
});

test('check: no Node rule falls back to the CLI requirement', async () => {
    const { out } = await run({ args: ['check', project()] });
    assert.match(nodeRow(out), /Node .* ui-build\.js has no Node rule/);
});

test('check: an unknown scope is reported and never downloaded', { skip: NO_SH }, async () => {
    const npm = fakeNpm(NPM_E404);
    const { out } = await run({ npm, args: ['check', project({ scope: '@evil-scope', min: `${MAJOR}.0.0`, expo: null })] });
    assert.match(out, /! Project type\s+unknown\s+@evil-scope in ui-build\.js is not a WaveMaker scope/);
    assert.match(out, /! Expo SDK\s+unknown\s+not downloaded from @evil-scope/);
    assert.deepStrictEqual(npm.calls(), []);
});

test('check: a folder without pom.xml fails the command', async () => {
    const { code, out } = await run({ args: ['check', fs.mkdtempSync(path.join(tmp, 'empty-'))] });
    assert.match(out, /is not a WaveMaker project folder/);
    assert.strictEqual(code, 1);
});

test('menu: opens only for --help or -h alone in a terminal', async () => {
    const cases = [['--help'], ['-h'], ['--help', '--ignoreUpgrade'], ['--help', '--verbose'], ['check', '--help'], []];
    const check = `const { isMenuRequest } = require(${JSON.stringify(path.join(ROOT, 'src/cli-menu'))}); console.log(JSON.stringify(${JSON.stringify(cases)}.map(isMenuRequest)));`;
    assert.deepStrictEqual(JSON.parse((await run({ script: withRoot(`process.stdin.isTTY = true; process.stdout.isTTY = true; ${check}`) })).out), [true, true, true, false, false, false]);
    assert.deepStrictEqual(JSON.parse((await run({ script: withRoot(check) })).out), [false, false, false, false, false, false]);
});

test('menu: show all commands, exit, a wrong number and closed input', async () => {
    const help = await menu(['3']);
    assert.match(help.out, /FULL HELP/);
    assert.strictEqual(help.code, 0);
    const exit = await menu(['9', '4']);
    assert.match(exit.out, /"9" is not an option/);
    assert.doesNotMatch(exit.out, /FULL HELP/);
    assert.strictEqual(exit.code, 0);
    assert.strictEqual((await menu([])).code, 1);
});

test('menu: check a typed project folder', async () => {
    const dir = project({ min: `${MAJOR + 1}.0.0` });
    const { code, out } = await menu(['1', optionNumber('Enter a project folder path'), dir, optionNumber('Exit')]);
    assert.match(out, new RegExp(`Project ${path.basename(dir)}`));
    assert.match(nodeRow(out), /✖ Node/);
    assert.match(out, /\d+\) Exit/);
    assert.strictEqual(code, 1);
});

test('update-project menu: npm unreachable still allows a Node-only change', { skip: NO_SH || NO_ZIP }, async () => {
    const zip = zipOf(project({ min: '22.22.3', max: '22.22.999999', expo: null }));
    const { code, out } = await updateInteractively(zip, fakeNpm(NPM_OFFLINE), ['1', '2', '22.23.4', optionNumber('Keep 11.16.1-rc.270'), 'y']);
    assert.match(out, /npm could not look up @wavemaker\/rn-codegen: connect ECONNREFUSED/);
    assert.match(out, /✔ Updated/);
    assert.strictEqual(code, 0);
    assert.match(spawnSync('unzip', ['-p', zip, 'ui-build.js']).stdout.toString(), /nodeMinVersion = '22\.23\.4'/);
});

test('update-project menu: keeping an unknown scope allows a Node-only change', { skip: NO_SH || NO_ZIP }, async () => {
    const npm = fakeNpm(NPM_E404);
    const zip = zipOf(project({ scope: '@evil-scope', min: '22.22.3', max: '22.22.999999', expo: null }));
    const { code, out } = await updateInteractively(zip, npm, ['1', '2', '22.23.4', optionNumber('Keep 11.16.1-rc.270'), 'y']);
    assert.match(out, /Keep unknown\s+@evil-scope/);
    assert.match(out, /@evil-scope\/rn-codegen is not published/);
    assert.match(out, /✔ Updated/);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(npm.calls(), ['view @evil-scope/rn-codegen dist-tags --json']);
});
