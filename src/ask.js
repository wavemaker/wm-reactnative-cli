const readline = require('readline');
const chalk = require('chalk');

/**
 * Asks a free-text question. Resolves with the trimmed answer ('' for Enter), or null on Ctrl+C / closed input.
 */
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

/**
 * Prints a numbered list and asks for a number until a valid one is given.
 * choices: [{ label, hint? }]. Resolves with the chosen index (0-based), or null on Ctrl+C / closed input.
 */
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

/**
 * Y/n question; Enter means yes. Resolves false on "n" or Ctrl+C.
 */
async function askYesNo(question) {
    const answer = await askText(`${question} ${chalk.dim('(Y/n)')}`);
    return answer !== null && ['', 'y', 'yes'].includes(answer.toLowerCase());
}

module.exports = { askText, askChoice, askYesNo };
