const os = require('os');
const path = require('path');
const readline = require('readline');
const chalk = require('chalk');

// Trimmed answer ('' for Enter), or null on Ctrl+C / closed input.
function askText(question) {
    return new Promise(resolve => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question(`${chalk.green('?')} ${chalk.bold(question)} `, answer => {
            resolve((answer || '').trim());
            rl.close();
        });
        rl.on('SIGINT', () => rl.close());
        rl.on('close', () => resolve(null));
    });
}

// Numbered list of { label, hint? }: the 0-based index picked, or null on Ctrl+C / closed input.
async function askChoice(question, choices) {
    console.log(`${chalk.green('?')} ${chalk.bold(question)}`);
    choices.forEach((c, i) => {
        console.log(`  ${chalk.cyan(`${i + 1})`)} ${c.label}${c.hint ? chalk.dim(`  ${c.hint}`) : ''}`);
    });
    for (;;) {
        const answer = await askText(`Enter a number (1-${choices.length}):`);
        if (answer === null) {
            return null;
        }
        const n = Number(answer);
        if (Number.isInteger(n) && n >= 1 && n <= choices.length) {
            return n - 1;
        }
        console.log(chalk.yellow(`  "${answer}" is not an option.`));
    }
}

// Enter means yes; "n" or Ctrl+C means no.
async function askYesNo(question) {
    const answer = await askText(`${question} ${chalk.dim('(Y/n)')}`);
    return answer !== null && ['', 'y', 'yes'].includes(answer.toLowerCase());
}

// Absolute path with ~ expanded and the quotes a dragged-in path gets removed; '' for Enter, null on Ctrl+C.
async function askPath(question) {
    const typed = await askText(question);
    return typed && path.resolve(typed.replace(/^['"]|['"]$/g, '').replace(/^~(?=$|\/)/, os.homedir()));
}

module.exports = { askText, askChoice, askYesNo, askPath };
