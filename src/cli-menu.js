// Interactive `wm-reactnative --help`: a numbered task menu. Only when --help is the whole command line in a terminal.
const os = require('os');
const path = require('path');
const chalk = require('chalk');

const pkg = require('../package.json');
const { askChoice, askText, askPath } = require('./ask');
const { isInteractive } = require('./required-version');
const { checkProjectCompatibility, listSyncedProjects, isProjectDir } = require('./project-compatibility');
const { updateProjectZip } = require('./project-update');
const { isPreviewUrl, downloadPreviewProject } = require('./preview-project');
const telemetry = require('./telemetry');

const MAX_LISTED_PROJECTS = 9;

// `wm-reactnative --help` (optionally with --ignoreUpgrade) in a terminal.
function isMenuRequest(argv) {
    const rest = argv.filter(a => !/^--(ignoreUpgrade|ignore-upgrade)(=true)?$/.test(a));
    return rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h') && isInteractive();
}

function tildify(dir) {
    const home = os.homedir();
    return dir.startsWith(home) ? `~${dir.slice(home.length)}` : dir;
}

async function askPreviewUrl() {
    for (;;) {
        const typed = await askText('Preview URL (e.g. https://<studio>/run-xxxx/MyApp_master/):');
        if (!typed) {
            return null;
        }
        if (isPreviewUrl(typed)) {
            return downloadPreviewProject(typed);
        }
        console.log(chalk.yellow('  That is not a http(s) URL. Try again, or press Enter to go back.'));
    }
}

// The current folder (if it is a project), recently synced projects, a preview URL (downloads it) or a typed path.
async function pickProject() {
    const cwd = process.cwd();
    const options = [];
    if (isProjectDir(cwd)) {
        options.push({ label: `Current folder (${path.basename(cwd)})`, hint: tildify(cwd), dir: cwd });
    }
    listSyncedProjects()
        .filter(dir => dir !== cwd)
        .slice(0, MAX_LISTED_PROJECTS)
        .forEach(dir => options.push({ label: path.basename(dir), hint: tildify(dir), dir }));
    options.push({ label: 'Enter a preview URL', hint: 'downloads the latest project from Studio', preview: true });
    options.push({ label: 'Enter a project folder path' });

    const picked = await askChoice('Which project?', options);
    if (picked === null) {
        return null;
    }
    if (options[picked].dir) {
        return options[picked].dir;
    }
    if (options[picked].preview) {
        return askPreviewUrl();
    }
    for (;;) {
        const dir = await askPath('Project folder (contains pom.xml):');
        if (!dir) {
            return null;
        }
        if (isProjectDir(dir)) {
            return dir;
        }
        console.log(chalk.yellow(`  No pom.xml in ${dir}. Try again, or press Enter to go back.`));
    }
}

// showHelp prints the regular yargs help.
async function showMenu({ showHelp }) {
    console.log(`${chalk.bold('wm-reactnative')} ${chalk.dim(`v${pkg.version}`)}\n`);
    const tasks = [
        {
            label: 'Check project compatibility',
            hint: 'CLI, Node, JDK, Xcode vs. the project\'s platform version',
            run: async () => {
                telemetry.start({ _: ['check'] });
                const dir = await pickProject();
                if (!dir) {
                    process.exitCode = 1;
                    return;
                }
                await checkProjectCompatibility(dir, { interactive: true });
            }
        },
        {
            label: 'Update project type / Node / platform version',
            hint: 'edits ui-build.js and pom.xml inside a project .zip',
            run: async () => {
                telemetry.start({ _: ['update-project'] });
                await updateProjectZip(null, { interactive: true });
            }
        },
        { label: 'Show all commands and options', run: async () => showHelp() },
        { label: 'Exit', run: async () => {} }
    ];
    const picked = await askChoice('What would you like to do?', tasks);
    if (picked === null) {
        process.exitCode = 1;
        return;
    }
    await tasks[picked].run();
}

module.exports = { isMenuRequest, showMenu };
