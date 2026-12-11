#!/usr/bin/env node

const {
    prepareProject,ejectProject, build, embed
} = require('./src/command');
const os = require('os');
const {
    runExpo, runAndroid, runIos, sync, runESBuildWebPreview
} = require('./src/expo-launcher');
const { runWeb } = require('./src/web-preview-launcher');
const { runMetroWebPreview } = require('./src/metro-web-preview-launcher');
const pkg = require('./package.json');
const { canDoAndroidBuild, canDoIosBuild, showConfirmation } = require('./src/requirements');
const { ensureRequiredVersion, isInteractive } = require('./src/required-version');
const { isMenuRequest, showMenu } = require('./src/cli-menu');
const { checkProjectCompatibility } = require('./src/project-compatibility');
const { updateProjectZip } = require('./src/project-update');
const { isPreviewUrl, downloadPreviewProject } = require('./src/preview-project');
// update-notifier >= 6 is ESM-only; a dynamic import() works from CommonJS on every Node version
// (a require() throws ERR_REQUIRE_ESM before Node 22.12).
import('update-notifier').then(({ default: updateNotifier }) => {
    updateNotifier({
        pkg: pkg,
        updateCheckInterval : 60 * 60 * 1000
    }).notify({
        defer: false
    });
}).catch(() => {});
const prompt = require('prompt');
const logger = require('./src/logger');
const telemetry = require('./src/telemetry');
const {calculateTotalSteps, androidBuildSteps, previewSteps} = require('./src/custom-logger/steps');
const {overallProgressBar} = require('./src/custom-logger/progress-bar')
const taskLogger = require('./src/custom-logger/task-logger').spinnerBar;

process.env.PUPPETEER_SKIP_DOWNLOAD = process.env.PUPPETEER_SKIP_DOWNLOAD || 'true';

global.rootDir = process.env.WM_REACTNATIVE_CLI || `${os.homedir()}/.wm-reactnative-cli`;
// src is the web react native project zip

async function handleDeprecatedCommands(args) {
    const syncCommand = `wm-reactnative sync ${args.previewUrl} ${args.clean ? '--clean' : ''} ${args.useProxy ? '--useProxy' : ''}`;
    const response = await showConfirmation(
        `Would you like to execute ${syncCommand} (yes/no) ?`
    );
    if (response !== 'y' && response !== 'yes') {
        process.exit();
    }
    sync(args.previewUrl, args.clean, args.useProxy);
}

// One `--help` line per runnable command; the yargs commands are hidden since yargs can't put subcommand arguments on one line.
const COMMAND_HELP = [
    ['build android [src]', 'build an Android apk/aab from the exported project (.zip or folder)'],
    ['build ios [src]', 'build an iOS ipa from the exported project (.zip or folder)'],
    ['eject expo [src] [dest]', 'turn the Expo project in [src] into a plain React Native project in [dest]'],
    ['prepare expo [src] [dest]', 'generate the native android / ios folders of [src] in [dest]'],
    ['embed android [src]', 'embed the app into an existing native Android app (--modulePath)'],
    ['embed ios [src]', 'embed the app into an existing native iOS app (--modulePath)'],
    ['run web-preview <previewUrl>', 'run a Studio preview in the web browser'],
    ['sync [previewUrl]', 'generate the Expo app for a Studio preview and keep it in sync'],
    ['check [src]', 'check this machine (CLI, Node, JDK, Xcode) against a project folder or preview URL'],
    ['update-project [src]', 'change project type, Node or platform version in a project .zip (keeps a backup)']
];

function commandListHelp() {
    const width = Math.max(...COMMAND_HELP.map(([cmd]) => cmd.length)) + 2;
    return COMMAND_HELP.map(([cmd, desc]) => `  $0 ${cmd.padEnd(width)}${desc}`).join('\n');
}

// Usage line + description for a top-level command's own --help, since it is hidden from the list.
function commandUsage(cmd) {
    const [usage, desc] = COMMAND_HELP.find(([c]) => c === cmd);
    return `$0 ${usage}\n\n${desc}`;
}

function buildCli() {
const width = require('yargs').terminalWidth();
return require('yargs')
    // Name the command after the package's bin, not the path it was started from (e.g. `node <dir>/wm-reactnative-cli`).
    .scriptName(Object.keys(pkg.bin)[0])
    .usage(`$0 <command> [arguments] [options]\n\nCommands:\n${commandListHelp()}`)
    .epilog([
        'Run $0 <command> --help to see its arguments and options.',
        'Add --verbose to build, run web-preview or sync to see the full logs.',
        `Full README and command reference: https://www.npmjs.com/package/${pkg.name}`
    ].join('\n'))
    .wrap(width ? Math.min(120, width) : null)
    .command('build', false, yargs => {
            yargs.command('android [src] [options]', 'build an Android apk/aab from [src] (.zip or folder)', yargs => {
                yargs.option('appId', {
                    alias: 'appId',
                    describe: 'unique application identifier',
                    type: 'string'
                })
                .option('aks', {
                    alias: 'aKeyStore',
                    describe: '(Android) path to keystore',
                    type: 'string'
                })
                .option('asp', {
                    alias: 'aStorePassword',
                    describe: '(Android) password to keystore',
                    type: 'string'
                })
                .option('aka', {
                    alias: 'aKeyAlias',
                    describe: '(Android) Alias name',
                    type: 'string'
                })
                .option('akp', {
                    alias: 'aKeyPassword',
                    describe: '(Android) password for key.',
                    type: 'string'
                })
                .option('p', {
                    alias: 'packageType',
                    describe: 'apk (or) bundle',
                    default: 'apk',
                    choices: ['apk', 'bundle']
                })
                .option('architecture', {
                    alias: 'arch',
                    describe: 'Specify the target architectures for the build (e.g., armeabi-v7a, arm64-v8a, x86, x86_64)',
                    type: 'array',
                    choices: ['armeabi-v7a', 'arm64-v8a', 'x86', 'x86_64'],
                })
            }, args => {
                args.platform = 'android';
                if(args.interactive){
                    overallProgressBar.enable();
                    // taskLogger.enableProgressBar();
                }else{
                    overallProgressBar.disable();
                    // taskLogger.disableProgressBar();
                }
                global.verbose = args.verbose;
                const totalCount = calculateTotalSteps(androidBuildSteps);
                overallProgressBar.setTotal(totalCount);
                build(args);
            })
            .command('ios [src] [options]', 'build an iOS ipa from [src] (.zip or folder)', yargs => {
                yargs.option('ic', {
                    alias: 'iCertificate',
                    describe: '(iOS) path of p12 certificate to use',
                    type: 'string'
                })
                .option('icp', {
                    alias: 'iCertificatePassword',
                    describe: '(iOS) password to unlock certificate',
                    type: 'string'
                })
                .option('ipf', {
                    alias: 'iProvisioningFile',
                    describe: '(iOS) path of the provisional profile to use',
                    type: 'string'
                });
            }, args => {
                args.platform = 'ios';
                if(args.interactive){
                    overallProgressBar.enable();
                    // taskLogger.enableProgressBar();
                }else{
                    overallProgressBar.disable();
                    // taskLogger.disableProgressBar();
                }
                global.verbose = args.verbose;
                const totalCount = calculateTotalSteps(androidBuildSteps);
                overallProgressBar.setTotal(totalCount);
                build(args)
            })
            yargs.positional('src', {
                describe: 'exported React Native project: the .zip downloaded from Studio, or its extracted folder (has wm_rn_config.json)',
                default: './',
                type: 'string',
                normalize: true
            })
            .option('dest', {
                alias: 'dest',
                describe: 'dest folder where the react native project will be extracted to',
                type: 'string'
            })
            .option('bt', {
                alias: 'buildType',
                describe: 'development (or) debug (or) production (or) release',
                default: 'debug',
                coerce: (val) => {
                    if (val === 'development') {
                        return 'debug';
                    }
                    if (val === 'production') {
                        return 'release';
                    }
                    return val;
                },
                choices: ['development', 'debug', 'production', 'release']
            })
            .option('localrnruntimepath', {
                alias: 'localrnruntimepath',
                describe: 'local path pointing to the app-rn-runtime folder',
                type: 'string'
            })
            .option('auto-eject', {
                alias: 'autoEject',
                describe: 'If set to true then project will be eject automatically without prompting any confirmations',
                default: false,
                type: 'boolean'
            })
            .option('verbose', {
                describe: 'If set to true, then detailed logs will be displayed.',
                default: false,
                type: 'boolean'
            })
            .option('interactive', {
                alias: 'i',
                describe: 'if set true, progress bar will show',
                default: false,
                type: 'boolean'
            });
    })
    .command('eject expo [src] [dest]',
        false,
        yargs => {
            yargs.usage(commandUsage('eject expo [src] [dest]')).positional('src', {
                describe: 'exported React Native project: the .zip downloaded from Studio, or its extracted folder (has wm_rn_config.json)',
                default: './',
                type: 'string',
                normalize: true
            })
            .positional('dest', {
                describe: 'folder to create the native project in',
                type: 'string'
            })
        },
        (args) => {
            ejectProject(args);
    }).command(
        'prepare expo [src] [dest]',
        false,
        (yargs) => {
          yargs
            .usage(commandUsage('prepare expo [src] [dest]'))
            .positional('src', {
              describe: 'exported React Native project: the .zip downloaded from Studio, or its extracted folder (has wm_rn_config.json)',
              default: './',
              type: 'string',
              normalize: true,
            })
            .positional('dest', {
              describe: 'folder to create the native project in',
              type: 'string',
            });
        },
        async (args) => {
            prepareProject(args);
        }
      ).command('embed', false,
        yargs => {
            yargs.command('android [src]',
                'Embed React Native project with Native Android project',
                yargs => {},
                (args) => {
                args.platform = 'android';
                return embed(args);
            }).command('ios [src]',
                'Embed React Native project with Native iOS project.',
                yargs => {},
                (args) => {
                args.platform = 'ios';
                return embed(args);
            }).positional('src', {
                describe: 'exported React Native project: the .zip downloaded from Studio, or its extracted folder (has wm_rn_config.json)',
                default: './',
                type: 'string',
                normalize: true
            })
            .option('dest', {
                alias: 'dest',
                describe: 'dest folder where the react native project will be extracted to',
                type: 'string'
            })
            .option('modulePath', {
                alias: 'mp',
                describe: 'path to the app module that needs to be embedded.',
                type: 'string',
                requiresArg: true
            });
        }
    ).command('run', false, (yargs) => {
        yargs.command('expo <previewUrl>',
            'no longer supported, use sync <previewUrl>',
            yargs => {
                yargs.option('web', {
                    describe: 'If set to true then web will be started.',
                    default: false,
                    type: 'boolean'
                });
            },
            async (args) => {
                console.log(`Command run expo is no longer supported, instead use sync command`);
                await handleDeprecatedCommands(args)
                // if (args.clean) {
                //     localStorage.clear();
                // }
                // runExpo(args.previewUrl, args.web, args.clean)
        }).command('web-preview <previewUrl>',
            'build the app from <previewUrl> and open it in the web browser',
            yargs => {
                yargs.option('proxyHost', {
                    describe: 'If provided, this will be used as the host name to the proxy server. By default, ip address is used as host name.'
                }).option('basePath', {
                    describe: 'Base Path at which the web preview has to be server.',
                    default: '/rn-bundle/',
                })
                .option('verbose', {
                    describe: 'If set to true, then detailed logs will be displayed.',
                    default: false,
                    type: 'boolean'
                })
                .option('interactive', {
                    alias: 'i',
                    describe: 'if set true, progress bar will show',
                    default: false,
                    type: 'boolean'
                })
                .option('metro', {
                    describe: 'Build with codegen\'s split-bundle (Metro) pipeline, as Studio does. Use --esbuild for projects on older codegen.',
                    default: false,
                    type: 'boolean'
                });
            },
            (args) => {
                if(args.interactive){
                    overallProgressBar.enable();
                    // taskLogger.enableProgressBar();
                }else{
                    overallProgressBar.disable();
                    // taskLogger.disableProgressBar();
                }
                global.verbose = args.verbose;
                const totalCount = calculateTotalSteps(previewSteps);
                const splits = args.previewUrl.split('#');
                args.previewUrl = splits[0];
                const authToken = splits[1];
                if (args.metro || args.esbuild) {
                    overallProgressBar.setTotal(totalCount-previewSteps[4].total);
                    (args.metro ? runMetroWebPreview : runESBuildWebPreview)(args.previewUrl, args.clean, authToken);
                } else {
                    overallProgressBar.setTotal(totalCount);
                    runWeb(args.previewUrl, args.clean, authToken, args.proxyHost, args.basePath);
                }
        }).command('android <previewUrl>',
            'no longer supported, use sync <previewUrl>',
            yargs => {},
            async (args) => {
                console.log(`Command run android is no longer supported, instead use sync command`);
                await handleDeprecatedCommands(args);
                // if (args.clean) {
                //     localStorage.clear();
                // }
                // if (await canDoAndroidBuild()) {
                //     runAndroid(args.previewUrl, args.clean);
                // }
        }).command('ios <previewUrl>',
            'no longer supported, use sync <previewUrl>',
            yargs => {},
            async (args) => {
                console.log(`Command run ios is no longer supported, instead use sync command`);
                await handleDeprecatedCommands(args);
                // if (args.clean) {
                //     localStorage.clear();
                // }
                // if (await canDoIosBuild()) {
                //     runIos(args.previewUrl, args.clean);
                // }
        }).positional('previewUrl', {
            describe: 'Studio preview URL of the app (https://.../run-xxxx/<app>)',
            type: 'string'
        }).option('clean', {
            describe: 'If set to true then all existing folders are removed.',
            default: false,
            type: 'boolean'
        });
    })
    .command('sync [previewUrl]', false, (yargs) => {
        yargs.usage(commandUsage('sync [previewUrl]')).positional('previewUrl', {
            describe: 'Studio preview URL of the app (https://.../run-xxxx/<app>)',
            type: 'string'
        }).option('useProxy', {
            describe: 'If set to true then all preview requests are routed through a internal proxy server.',
            default: false,
            type: 'boolean'
        }).option('clean', {
            describe: 'If set to true then all existing folders are removed.',
            default: false,
            type: 'boolean'
        })
        .option('verbose', {
            describe: 'If set to true, then detailed logs will be displayed.',
            default: false,
            type: 'boolean'
        })
        .option('interactive', {
            alias: 'i',
            describe: 'if set true, progress bar will show',
            default: false,
            type: 'boolean'
        });
    }, (args) => {
        if(args.interactive){
            overallProgressBar.enable();
            // taskLogger.enableProgressBar();
        }else{
            overallProgressBar.disable();
            // taskLogger.disableProgressBar();
        }
        global.verbose = args.verbose;
        const totalCount = calculateTotalSteps(previewSteps);
        overallProgressBar.setTotal(totalCount);
        sync(args.previewUrl, args.clean, args.useProxy);
    })
    .command('check [src]', false, (yargs) => {
        yargs.usage(commandUsage('check [src]')).positional('src', {
            describe: 'WaveMaker project folder (contains pom.xml), or a preview URL to download the project from',
            default: '.',
            type: 'string'
        });
    }, async (args) => {
        let projectDir = args.src;
        if (isPreviewUrl(projectDir)) {
            projectDir = await downloadPreviewProject(projectDir);
            if (!projectDir) {
                process.exitCode = 1;
                return;
            }
        }
        await checkProjectCompatibility(projectDir, { interactive: isInteractive() });
    })
    .command('update-project [src]', false, (yargs) => {
        yargs.usage(commandUsage('update-project [src]')).positional('src', {
            describe: 'Project export .zip (contains pom.xml and ui-build.js)',
            type: 'string'
        }).option('projectType', {
            describe: 'project type to set (NPM_PACKAGE_SCOPE in ui-build.js: ai = @wavemaker-ai, classic = @wavemaker)',
            choices: ['ai', 'classic'],
            coerce: value => (typeof value === 'string' ? value.toLowerCase() : value),
            type: 'string'
        }).option('nodeVersion', {
            describe: 'Node version to set in ui-build.js (nodeMinVersion; nodeMaxVersion becomes <major>.<minor>.999999)',
            type: 'string'
        }).option('platformVersion', {
            describe: 'platform version to set in pom.xml (wavemaker.app.runtime.ui.version): a version or a dist-tag such as latest',
            type: 'string'
        }).option('yes', {
            alias: 'y',
            describe: 'apply without asking for confirmation (outside a terminal, needed to downgrade the platform version)',
            default: false,
            type: 'boolean'
        });
    }, (args) => updateProjectZip(args.src, {
        projectType: args.projectType,
        nodeVersion: args.nodeVersion,
        platformVersion: args.platformVersion,
        yes: args.yes,
        interactive: isInteractive()
    }))
    .option('ignoreUpgrade', {
        describe: 'Skip the required CLI upgrade check and run the command on the installed version.',
        default: false,
        type: 'boolean',
        global: true
    })
    .middleware(telemetry.start)
    .help('h')
    .alias('h', 'help');
}

if (isMenuRequest(process.argv.slice(2))) {
    showMenu({ showHelp: () => buildCli().showHelp('log') });
} else {
    ensureRequiredVersion().then(proceed => {
        if (proceed) {
            buildCli().argv;
        }
    });
}
