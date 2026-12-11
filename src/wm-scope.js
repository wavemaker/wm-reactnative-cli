const fs = require('fs-extra');
const path = require('path');
const logger = require('./logger');

const loggerLabel = 'wm-scope';

const SCOPES = Object.freeze({
    CLASSIC: '@wavemaker',
    AI: '@wavemaker-ai'
});

const DEFAULT_SCOPE = SCOPES.CLASSIC;
const SCOPED_PACKAGES = ['app-rn-runtime', 'rn-codegen', 'rn-app'];
const UI_BUILD_FILE = 'ui-build.js';
const UI_BUILD_SCOPE_PATTERN = /(NPM_PACKAGE_SCOPE\s*=\s*['"])(@[a-z0-9][a-z0-9._~-]*)(['"])/;
// ui-build.js restricts Node to [nodeMinVersion, nodeMaxVersion), the same rule Studio's build enforces.
const NODE_MIN_PATTERN = /(nodeMinVersion\s*=\s*['"])([\d.]+)(['"])/;
const NODE_MAX_PATTERN = /(nodeMaxVersion\s*=\s*['"])([\d.]+)(['"])/;

function isKnownScope(scope) {
    return Object.values(SCOPES).includes(scope);
}

function projectTypeName(scope) {
    if (!isKnownScope(scope)) {
        return 'unknown';
    }
    return scope === SCOPES.AI ? 'AI' : 'Classic';
}

function onlyOne(scopes) {
    const found = [...new Set(scopes.filter(Boolean))];
    return found.length === 1 ? found[0] : null;
}

function readScopeFromPackageJson(dir) {
    const file = path.join(dir, 'package.json');
    if (!fs.existsSync(file)) {
        return null;
    }
    let pkg;
    try {
        pkg = fs.readJSONSync(file);
    } catch (e) {
        return null;
    }
    const deps = Object.keys({...pkg.dependencies, ...pkg.devDependencies});
    return onlyOne(Object.values(SCOPES).map(scope =>
        SCOPED_PACKAGES.some(p => deps.includes(`${scope}/${p}`)) && scope));
}

function readScopeFromNodeModules(dir) {
    return onlyOne(Object.values(SCOPES).map(scope =>
        fs.existsSync(path.join(dir, 'node_modules', scope, 'app-rn-runtime')) && scope));
}

// NPM_PACKAGE_SCOPE declared in the project's ui-build.js, or null (no file / no declaration). No logging.
function readDeclaredScope(projectDir) {
    const file = path.join(projectDir, UI_BUILD_FILE);
    const match = fs.existsSync(file)
        && fs.readFileSync(file, { encoding: 'utf-8' }).match(UI_BUILD_SCOPE_PATTERN);
    return match ? match[2] : null;
}

function getProjectScope(projectDir) {
    const file = path.join(projectDir, UI_BUILD_FILE);
    const scope = readDeclaredScope(projectDir);
    if (scope) {
        logger.info({ label: loggerLabel, message: `using ${scope} packages, as declared in ${file}.` });
        return scope;
    }
    logger.warn({ label: loggerLabel, message: `no NPM_PACKAGE_SCOPE found in ${file}, using ${DEFAULT_SCOPE}.` });
    return DEFAULT_SCOPE;
}

function getAppScope(appDir) {
    return readScopeFromPackageJson(appDir) || readScopeFromNodeModules(appDir);
}

module.exports = {
    SCOPES,
    DEFAULT_SCOPE,
    UI_BUILD_FILE,
    UI_BUILD_SCOPE_PATTERN,
    NODE_MIN_PATTERN,
    NODE_MAX_PATTERN,
    isKnownScope,
    projectTypeName,
    readDeclaredScope,
    getProjectScope,
    getAppScope
};
