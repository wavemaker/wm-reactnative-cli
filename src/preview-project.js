/**
 * Downloads the project behind a Studio preview URL, so local tools (e.g. the compatibility check) can read it.
 *
 * Uses the same folder and download path as `wm-reactnative sync` (~/.wm-reactnative-cli/wm-projects/<app>):
 * an earlier sync's folder is refreshed to the latest Studio state (its target/ folder is kept), and the Studio
 * login token is asked for only when the stored one has expired.
 */
const fs = require('fs-extra');
const path = require('path');
const chalk = require('chalk');

const { setupProject } = require('./project-sync.service');
const { getProjectName, getLocalProjectDir } = require('./expo-launcher');

function isPreviewUrl(value) {
    return /^https?:\/\//i.test(value || '');
}

function normalizePreviewUrl(url) {
    return url.trim().replace(/\/+$/, '');
}

/**
 * Resolves with the local project folder (contains pom.xml), or null when the project could not be downloaded.
 */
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
    const projectDir = getLocalProjectDir(projectName);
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
