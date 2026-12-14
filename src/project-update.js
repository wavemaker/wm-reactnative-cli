// update-project: edits the project type, Node version and platform version inside a project export (.zip).
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const chalk = require('chalk');
const execa = require('execa');
const extract = require('extract-zip');
const semver = require('semver');

const { SCOPES, UI_BUILD_FILE, UI_BUILD_SCOPE_PATTERN: SCOPE_LINE_PATTERN, NODE_MIN_PATTERN, NODE_MAX_PATTERN,
    projectTypeName, readDeclaredScope } = require('./wm-scope');
const { RUNTIME_VERSION_PATTERN, readPomRuntimeVersion, isValidRuntimeVersion } = require('./utils');
const { askText, askChoice, askYesNo, askPath } = require('./ask');

const POM_FILE = 'pom.xml';
const NODE_VERSION_FORMAT = /^\d+\.\d+\.\d+$/;
// The runtime version in pom.xml is the version of these packages (CLI and Studio install them with it).
const RUNTIME_PACKAGE = 'rn-codegen';

// null for E404 (not published); any other npm failure (network, auth, timeout) throws npm's reason.
async function npmViewJson(args) {
    const res = await execa('npm', ['view', ...args, '--json'], { timeout: 30000, reject: false });
    const json = res.stdout ? JSON.parse(res.stdout) : null;
    const error = json && json.error;
    if (res.exitCode === 0 && !error) {
        return json;
    }
    if (error && error.code === 'E404') {
        return null;
    }
    throw new Error(`npm could not look up ${args[0]}: ${(error && error.summary) || (res.stderr || res.shortMessage).split('\n')[0]}`);
}

// { latest: '12.1.2-next.28042', ... } for <scope>/rn-codegen, or null.
function fetchPlatformTags(scope) {
    return npmViewJson([`${scope}/${RUNTIME_PACKAGE}`, 'dist-tags']);
}

async function platformVersionExists(scope, version) {
    return isValidRuntimeVersion(version) && !!(await npmViewJson([`${scope}/${RUNTIME_PACKAGE}@${version}`, 'version']));
}

function isOlder(version, than) {
    return isValidRuntimeVersion(version) && isValidRuntimeVersion(than) && semver.lt(version, than);
}

// Folder (inside the extracted zip) that holds pom.xml: the zip root, or a single top-level folder.
function findProjectRoot(extractDir) {
    if (fs.existsSync(path.join(extractDir, POM_FILE))) {
        return extractDir;
    }
    const dirs = fs.readdirSync(extractDir)
        .filter(n => n !== '__MACOSX')
        .map(n => path.join(extractDir, n))
        .filter(d => fs.lstatSync(d).isDirectory() && fs.existsSync(path.join(d, POM_FILE)));
    return dirs.length === 1 ? dirs[0] : null;
}

// Copy of the zip with the changed files: `zip` replaces only those entries; Windows rebuilds it with tar.
async function writeZip(originalZip, extractDir, changedFiles, outZip) {
    if (process.platform === 'win32') {
        await execa('tar', ['-a', '-c', '-f', outZip, '-C', extractDir, '--', ...fs.readdirSync(extractDir)]);
        return;
    }
    fs.copyFileSync(originalZip, outZip);
    const entries = changedFiles.map(f => path.relative(extractDir, f).split(path.sep).join('/'));
    await execa('zip', ['-q', outZip, '--', ...entries], { cwd: extractDir });
}

function timestamp() {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// --projectType values → package scope
const PROJECT_TYPES = { ai: SCOPES.AI, classic: SCOPES.CLASSIC };

// Keep the current scope (known or not) or change to any other WaveMaker scope.
async function chooseProjectType(current) {
    const scopes = [current, ...Object.values(SCOPES).filter(s => s !== current)];
    const picked = await askChoice(`Project type (NPM_PACKAGE_SCOPE in ${UI_BUILD_FILE})?`,
        scopes.map((scope, i) => ({ label: `${i ? 'Change to' : 'Keep'} ${projectTypeName(scope)}`, hint: scope })));
    return picked === null ? null : scopes[picked];
}

async function choosePlatformVersion(scope, current, tags) {
    const choices = Object.keys(tags)
        .sort((a, b) => (a === 'latest' ? -1 : b === 'latest' ? 1 : a.localeCompare(b)))
        .map(tag => ({
            label: `${tag}  ${tags[tag]}`,
            hint: isOlder(tags[tag], current) ? `older than ${current}` : '',
            version: tags[tag]
        }));
    choices.push({ label: `Keep ${current}`, version: current, keep: true });
    choices.push({ label: 'Enter a version' });
    for (;;) {
        const picked = await askChoice(`Platform version (${scope}/${RUNTIME_PACKAGE})?`, choices);
        if (picked === null) {
            return null;
        }
        let version = choices[picked].version;
        if (!version) {
            version = await askText('Version:');
            if (!version) {
                continue;
            }
        }
        if (choices[picked].keep || await platformVersionExists(scope, version)) {
            return version;
        }
        console.log(chalk.yellow(`  ${scope}/${RUNTIME_PACKAGE}@${version} is not published. Pick another version.`));
    }
}

// Non-interactive value for --platformVersion: a dist-tag name (latest, next, ...) or an exact version.
async function resolvePlatformVersion(scope, requested, tags) {
    const version = (tags && tags[requested]) || requested;
    return (await platformVersionExists(scope, version)) ? version : null;
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// nodeMaxVersion becomes <major>.<minor>.999999 and every mention of the old version becomes the new one.
function setNodeVersion(uiBuild, oldVersion, newVersion) {
    const [major, minor] = newVersion.split('.');
    let text = uiBuild.replace(NODE_MAX_PATTERN, (m, pre, v, post) => `${pre}${major}.${minor}.999999${post}`);
    // whole versions only: 22.22.3 must not match inside 22.22.30 or 122.22.3
    const mention = new RegExp(`(?<![\\d.])${escapeRegExp(oldVersion)}(?![\\d])`, 'g');
    let count = 0;
    text = text.replace(mention, () => { count++; return newVersion; });
    return { text, count };
}

async function chooseNodeVersion(current) {
    const picked = await askChoice(`Node version (nodeMinVersion in ${UI_BUILD_FILE})?`, [
        { label: `Keep ${current}` },
        { label: 'Enter a version', hint: 'e.g. 22.11.0' }
    ]);
    if (picked === null) {
        return null;
    }
    if (picked === 0) {
        return current;
    }
    for (;;) {
        const typed = await askText('Node version (x.y.z):');
        if (!typed) {
            return current;
        }
        const version = typed.replace(/^v/, '');
        if (NODE_VERSION_FORMAT.test(version)) {
            return version;
        }
        console.log(chalk.yellow(`  "${typed}" is not a x.y.z version.`));
    }
}

async function askZipPath() {
    for (;;) {
        const file = await askPath('Project zip path:');
        if (!file) {
            return null;
        }
        if (fs.existsSync(file) && /\.zip$/i.test(file)) {
            return file;
        }
        console.log(chalk.yellow(`  ${file} is not a .zip file. Try again, or press Enter to go back.`));
    }
}

function fail(message) {
    console.error(chalk.red(`✖ ${message}`));
    process.exitCode = 1;
    return false;
}

// Values missing from options are asked for when interactive. Resolves true when the zip was updated.
async function updateProjectZip(zipPath, options = {}) {
    const interactive = !!options.interactive;
    if (!zipPath) {
        zipPath = interactive ? await askZipPath() : null;
        if (!zipPath) {
            return fail('Give the project .zip path.');
        }
    }
    zipPath = path.resolve(zipPath);
    if (!fs.existsSync(zipPath)) {
        return fail(`${zipPath} not found.`);
    }
    if (!/\.zip$/i.test(zipPath)) {
        return fail(`${zipPath} is not a .zip file.`);
    }
    const requestedType = options.projectType && String(options.projectType).toLowerCase();
    if (requestedType && !PROJECT_TYPES[requestedType]) {
        return fail(`--projectType must be ${Object.keys(PROJECT_TYPES).join(' or ')}.`);
    }
    const requestedNode = options.nodeVersion && String(options.nodeVersion).replace(/^v/, '');
    if (requestedNode && !NODE_VERSION_FORMAT.test(requestedNode)) {
        return fail('--nodeVersion must be a x.y.z version, e.g. 22.11.0.');
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-rn-update-'));
    try {
        const extractDir = path.join(tmp, 'project');
        console.log(chalk.dim(`  Extracting ${path.basename(zipPath)} ...`));
        await extract(zipPath, { dir: extractDir });
        const root = findProjectRoot(extractDir);
        if (!root) {
            return fail(`No ${POM_FILE} found in ${path.basename(zipPath)} (looked at the root and one folder down).`);
        }
        const pomFile = path.join(root, POM_FILE);
        const uiBuildFile = path.join(root, UI_BUILD_FILE);
        // Editing through a symlinked entry would change a file outside the extracted copy.
        const linked = [pomFile, uiBuildFile].find(f => {
            const stat = fs.lstatSync(f, { throwIfNoEntry: false });
            return stat && stat.isSymbolicLink();
        });
        if (linked) {
            return fail(`${path.relative(extractDir, linked)} in ${path.basename(zipPath)} is a symbolic link; the zip was not changed.`);
        }
        const pom = fs.readFileSync(pomFile, 'utf-8');
        const currentVersion = readPomRuntimeVersion(pom);
        if (!currentVersion) {
            return fail(`No wavemaker.app.runtime.ui.version in ${POM_FILE}.`);
        }
        const uiBuild = fs.existsSync(uiBuildFile) ? fs.readFileSync(uiBuildFile, 'utf-8') : null;
        const declaredScope = readDeclaredScope(root);
        const currentScope = declaredScope || SCOPES.CLASSIC;
        const currentNode = uiBuild && (uiBuild.match(NODE_MIN_PATTERN) || [])[2];
        const currentNodeMax = uiBuild && (uiBuild.match(NODE_MAX_PATTERN) || [])[2];

        console.log(`\n${chalk.bold('Project')} ${path.basename(root === extractDir ? zipPath : root)}`);
        console.log(`  Project type      ${declaredScope
            ? `${projectTypeName(currentScope)} ${chalk.dim(`(${currentScope})`)}`
            : chalk.yellow(`no NPM_PACKAGE_SCOPE in ${UI_BUILD_FILE}`)}`);
        console.log(`  Node version      ${currentNode
            ? `${currentNode}${currentNodeMax ? chalk.dim(` (max ${currentNodeMax})`) : ''}`
            : chalk.yellow(`no nodeMinVersion in ${UI_BUILD_FILE}`)}`);
        console.log(`  Platform version  ${currentVersion}\n`);

        // 1. project type (package scope)
        let scope = (requestedType && PROJECT_TYPES[requestedType]) || null;
        if (!scope && declaredScope && interactive) {
            scope = await chooseProjectType(currentScope);
            if (!scope) {
                return fail('Cancelled.');
            }
        }
        scope = scope || currentScope;
        if (scope !== currentScope && !declaredScope) {
            return fail(`Can't change the project type: ${UI_BUILD_FILE} has no NPM_PACKAGE_SCOPE line.`);
        }

        // 2. node version
        let nodeVersion = requestedNode || null;
        if (!nodeVersion && currentNode && interactive) {
            nodeVersion = await chooseNodeVersion(currentNode);
            if (!nodeVersion) {
                return fail('Cancelled.');
            }
        }
        nodeVersion = nodeVersion || currentNode;
        if (nodeVersion !== currentNode && !currentNode) {
            return fail(`Can't change the Node version: ${UI_BUILD_FILE} has no nodeMinVersion.`);
        }

        // 3. platform version (published versions differ per project type, so look them up for the chosen one)
        let version;
        if (options.platformVersion) {
            version = await resolvePlatformVersion(scope, options.platformVersion, await fetchPlatformTags(scope));
            if (!version) {
                return fail(`${scope}/${RUNTIME_PACKAGE}@${options.platformVersion} is not published.`);
            }
        } else if (interactive) {
            const tags = await fetchPlatformTags(scope).catch(e => {
                console.log(chalk.yellow(`  ${e.message}`));
                return {};
            });
            if (!tags) {
                console.log(chalk.yellow(`  ${scope}/${RUNTIME_PACKAGE} is not published.`));
            }
            version = await choosePlatformVersion(scope, currentVersion, tags || {});
            if (!version) {
                return fail('Cancelled.');
            }
        } else {
            version = currentVersion;
        }
        if (scope !== currentScope && version === currentVersion && !(await platformVersionExists(scope, version))) {
            return fail(`${scope}/${RUNTIME_PACKAGE}@${version} is not published; pick a platform version for ${projectTypeName(scope)} projects.`);
        }

        // 4. summary + confirm (ui-build.js edits are applied to a copy of its text first)
        const changes = [];
        let newUiBuild = uiBuild;
        if (scope !== currentScope) {
            newUiBuild = newUiBuild.replace(SCOPE_LINE_PATTERN, (m, pre, v, post) => `${pre}${scope}${post}`);
            changes.push({
                file: uiBuildFile,
                label: `${UI_BUILD_FILE}  Project type       ${projectTypeName(currentScope)} → ${projectTypeName(scope)}`
                    + chalk.dim(` (NPM_PACKAGE_SCOPE ${scope})`)
            });
        }
        if (nodeVersion !== currentNode) {
            const node = setNodeVersion(newUiBuild, currentNode, nodeVersion);
            newUiBuild = node.text;
            const [major, minor] = nodeVersion.split('.');
            changes.push({
                file: uiBuildFile,
                label: `${UI_BUILD_FILE}  Node version       ${currentNode} → ${nodeVersion}`
                    + chalk.dim(` (${node.count} place${node.count === 1 ? '' : 's'}; max ${major}.${minor}.999999)`)
            });
        }
        const downgrade = isOlder(version, currentVersion);
        if (version !== currentVersion) {
            changes.push({
                file: pomFile,
                label: `${POM_FILE}      Platform version   ${currentVersion} → ${version}` + (downgrade ? chalk.yellow('  (downgrade)') : '')
            });
        }
        if (!changes.length) {
            console.log(chalk.green('✔ Nothing to change.'));
            return true;
        }
        console.log(chalk.bold('Changes:'));
        changes.forEach(c => console.log(`  ${c.label}`));
        if (downgrade && !interactive && !options.yes) {
            return fail(`${version} is older than ${currentVersion}; add --yes to downgrade. The zip was not changed.`);
        }
        if (interactive && !options.yes && !(await askYesNo(`Update ${path.basename(zipPath)}?`))) {
            return fail('Cancelled, the zip was not changed.');
        }

        // 5. edit only the matched text
        if (newUiBuild !== uiBuild) {
            fs.writeFileSync(uiBuildFile, newUiBuild);
        }
        if (version !== currentVersion) {
            fs.writeFileSync(pomFile, pom.replace(RUNTIME_VERSION_PATTERN, (m, pre, v, post) => `${pre}${version}${post}`));
        }

        // 6. write a new zip next to the temp files, keep a backup, then replace the original
        const outZip = path.join(tmp, 'updated.zip');
        await writeZip(zipPath, extractDir, [...new Set(changes.map(c => c.file))], outZip);
        const stamp = timestamp();
        let backup = zipPath.replace(/\.zip$/i, `-backup-${stamp}.zip`);
        for (let i = 2; fs.existsSync(backup); i++) {
            backup = zipPath.replace(/\.zip$/i, `-backup-${stamp}-${i}.zip`);
        }
        fs.copyFileSync(zipPath, backup);
        fs.copyFileSync(outZip, zipPath);

        console.log(`${chalk.green('✔')} Updated ${zipPath}`);
        console.log(chalk.dim(`  Original kept at ${backup}`));
        return true;
    } catch (e) {
        return fail(`Could not update the zip: ${e.message}`);
    } finally {
        fs.removeSync(tmp);
    }
}

module.exports = { updateProjectZip };
