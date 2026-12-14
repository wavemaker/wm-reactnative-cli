// Downloads a Studio preview's project into the same folder `sync` uses (~/.wm-reactnative-cli/wm-projects/<app>).
const fs = require('fs-extra');
const path = require('path');
const chalk = require('chalk');

const { setupProject } = require('./project-sync.service');
const { getProjectName } = require('./expo-launcher');
const { getLocalProjectDir } = require('./utils');

function isPreviewUrl(value) {
    return /^https?:\/\//i.test(value || '');
}

function normalizePreviewUrl(url) {
    return url.trim().replace(/\/+$/, '');
}

// Resolves with the project folder (contains pom.xml), or null when it could not be downloaded.
async function downloadPreviewProject(previewUrl) {
    previewUrl = normalizePreviewUrl(previewUrl);
    let projectName;
    try {
        projectName = await getProjectName(previewUrl);
    } catch (e) {
        console.error(chalk.red(`✖ Could not read the app from ${previewUrl}: ${e.message}`));
        console.error('  Check the URL and that the preview is running (Run the app once in Studio).');
        return null;
    }
    let projectDir;
    try {
        projectDir = getLocalProjectDir(projectName);
    } catch (e) {
        console.error(chalk.red(`✖ ${e.message}`));
        return null;
    }
    console.log(`${chalk.blue('●')} Downloading ${chalk.bold(projectName)} to ${chalk.dim(projectDir)}`);
    fs.mkdirpSync(projectDir);
    try {
        await setupProject(previewUrl, projectName, projectDir);
    } catch (e) {
        console.error(chalk.red(`✖ Could not download the project: ${e.message}`));
        return null;
    }
    if (!fs.existsSync(path.join(projectDir, 'pom.xml'))) {
        console.error(chalk.red('✖ The project was not downloaded (no pom.xml). Check the login token and that the preview is running.'));
        return null;
    }
    return projectDir;
}

module.exports = { isPreviewUrl, downloadPreviewProject };
