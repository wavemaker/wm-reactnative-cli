const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');

global.rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-cli-test-'));

const { getUiVersion, isValidRuntimeVersion, getLocalProjectDir } = require('../src/utils');
const { ExecError, describeCommand } = require('../src/exec');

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
});

test('ExecError never includes arguments', () => {
    const name = describeCommand('/usr/bin/keytool', ['-storepass', 'S3CRET', '-keystore', '/Users/me/k.jks']);
    assert.strictEqual(name, 'keytool');
    assert.strictEqual(describeCommand('security', ['import', 'cert.p12', '-P', 'S3CRET']), 'security import');
    const err = new ExecError(name, 1, ['line 1', 'line 2', 'line 3', 'line 4', 'line 5']);
    assert.ok(!err.message.includes('S3CRET'));
    assert.strictEqual(err.message, 'keytool exited with code 1: line 1 | … | line 4 | line 5');
});
