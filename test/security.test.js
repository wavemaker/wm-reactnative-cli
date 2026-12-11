const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

global.rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-cli-test-'));
test.after(() => fs.removeSync(global.rootDir));

const { getUiVersion, isValidRuntimeVersion, getLocalProjectDir } = require('../src/utils');
const { exec } = require('../src/exec');
const { updateProjectZip } = require('../src/project-update');
const { certificateCommonName } = require('../src/ios');
const logger = require('../src/logger');

async function logsDuring(fn) {
    const levels = ['info', 'debug', 'warn', 'error'];
    const originals = levels.map(level => logger[level]);
    const lines = [];
    levels.forEach(level => {
        logger[level] = entry => lines.push(JSON.stringify(entry));
    });
    try {
        await fn();
    } finally {
        levels.forEach((level, i) => {
            logger[level] = originals[i];
        });
    }
    return lines;
}

function projectWithVersion(version) {
    const dir = fs.mkdtempSync(path.join(global.rootDir, 'project-'));
    fs.writeFileSync(path.join(dir, 'pom.xml'),
        `<project><properties><wavemaker.app.runtime.ui.version>${version}</wavemaker.app.runtime.ui.version></properties></project>`);
    return dir;
}

test('runtime version: plain versions are accepted', () => {
    ['11.15.5', '11.15.5-rc.647897', '12.1.2-next.28042'].forEach(v => {
        assert.ok(isValidRuntimeVersion(v), v);
        assert.strictEqual(getUiVersion(projectWithVersion(v)), v);
    });
});

test('runtime version: npm specs that fetch code are rejected', () => {
    ['git+https://evil.example/repo', 'git+file:///tmp/evil', 'file:../evil', 'https://evil.example/x.tgz',
        'github:evil/repo', 'latest', '1.0.0 || git+x', ''].forEach(v => {
        assert.ok(!isValidRuntimeVersion(v), v);
    });
    assert.throws(() => getUiVersion(projectWithVersion('git+file:///tmp/evil')), /not a version/);
});

test('project folder stays inside wm-projects', () => {
    const root = path.join(global.rootDir, 'wm-projects');
    ['../../escape', '..', '.', 'a/b', 'a\\b', '/etc', 'C:evil', '', 'My App (1)', 'Ünïcode'].forEach(name => {
        assert.strictEqual(path.dirname(getLocalProjectDir(name)), root, JSON.stringify(name));
    });
    assert.strictEqual(path.basename(getLocalProjectDir('My App (1)')), 'My_App__1_');
    assert.strictEqual(path.basename(getLocalProjectDir('My  App')), 'My_App');
});

test('exec errors never include arguments', async () => {
    const script = "for (let i = 1; i <= 5; i++) console.error('line ' + i); process.exit(3)";
    const err = await exec(process.execPath, ['-e', script, '--', '-storepass', 'S3CRET'], { log: false }).then(() => null, e => e);
    assert.ok(err && !err.message.includes('S3CRET'), err && err.message);
    assert.strictEqual(err.message, `${path.basename(process.execPath)} exited with code 3: line 1 | … | line 4 | line 5`);
});

test('exec errors from a shell command name only its program', async () => {
    const err = await exec('sh -c "exit 3" /bin/x -passin pass:S3CRET', null, { shell: true, log: false }).then(() => null, e => e);
    assert.strictEqual(err && err.message, 'sh exited with code 3');
});

test('certificate name is read without the password reaching a shell or the logs', { skip: spawnSync('openssl', ['version']).status !== 0 && 'openssl not installed' }, async () => {
    const dir = fs.mkdtempSync(path.join(global.rootDir, 'cert-'));
    const pwned = path.join(dir, 'PWNED');
    const password = `p@ss w'rd"$(touch ${pwned})`;
    const p12 = path.join(dir, 'cert.p12');
    const openssl = (...args) => assert.strictEqual(spawnSync('openssl', args, { cwd: dir }).status, 0, args[0]);
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'key.pem', '-out', 'cert.pem', '-days', '1',
        '-subj', '/CN=iPhone Distribution: Probe (TEAM1)/OU=TEAM1');
    openssl('pkcs12', '-export', '-in', 'cert.pem', '-inkey', 'key.pem', '-out', p12, '-passout', `pass:${password}`);
    let name, wrong;
    const lines = await logsDuring(async () => {
        name = await certificateCommonName(p12, password);
        wrong = await certificateCommonName(p12, `${password}x`).then(() => null, e => e);
    });
    assert.strictEqual(name, 'iPhone Distribution: Probe (TEAM1)');
    assert.ok(wrong && !wrong.message.includes('p@ss'), wrong && wrong.message);
    assert.ok(!fs.existsSync(pwned));
    assert.deepStrictEqual(lines.filter(line => line.includes('p@ss') || line.includes('PRIVATE KEY')), []);
});

test('update-project never edits through a symlink in the zip', { skip: spawnSync('zip', ['-v']).status !== 0 && 'zip not installed' }, async () => {
    const original = "const NPM_PACKAGE_SCOPE = '@wavemaker';\nconst nodeMinVersion = '22.22.3';\n";
    const outside = path.join(global.rootDir, 'outside-ui-build.js');
    fs.writeFileSync(outside, original);
    const src = fs.mkdtempSync(path.join(global.rootDir, 'zip-src-'));
    fs.writeFileSync(path.join(src, 'pom.xml'), '<wavemaker.app.runtime.ui.version>11.15.5</wavemaker.app.runtime.ui.version>');
    fs.symlinkSync(outside, path.join(src, 'ui-build.js'));
    const zip = path.join(src, 'project.zip');
    spawnSync('zip', ['-q', '-y', zip, 'pom.xml', 'ui-build.js'], { cwd: src });
    const before = fs.readFileSync(zip);
    assert.strictEqual(await updateProjectZip(zip, { nodeVersion: '22.23.4' }), false);
    process.exitCode = 0;
    assert.strictEqual(fs.readFileSync(outside, 'utf-8'), original);
    assert.ok(before.equals(fs.readFileSync(zip)));
});
