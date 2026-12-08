const execa = require('execa');
const logger = require('./logger');
const loggerLabel = 'exec';

function isErrorWithoutWarning(v) {
    const lowerV = v.toLowerCase();
    return lowerV.includes("error") && (!lowerV.includes("warning") && !lowerV.includes("warn"));
}

class ExecError extends Error {
    constructor(command, code, stderr) {
        const lines = stderr.length > 4 ? [stderr[0], '…', ...stderr.slice(-2)] : stderr;
        const tail = lines.join(' | ');
        super(`${command} exited with code ${code}${tail ? `: ${tail}` : ''}`);
        this.name = 'ExecError';
        this.command = command;
        this.code = code;
        this.stderr = stderr;
    }
    toString() {
        return this.message;
    }
}

function describeCommand(cmd, args, options) {
    const name = cmd.substr(cmd.lastIndexOf('/') + 1);
    if (!args || !args.length) {
        return name;
    }
    if (options && options.log === false) {
        return /^[a-z][a-z-]*$/.test(args[0]) ? `${name} ${args[0]}` : name;
    }
    return `${name} ${args.join(' ')}`;
}

class OutputPipe {
    constructor(bufferSize, log, loggerLabel) {
        this.output = '';
        this.content = [];
        this.errorLines = [];
        this.bufferSize = bufferSize || 100;
        this.logOutput = (log !== false);
        this.loggerLabel = loggerLabel;
    }
    log(str, isErrorType) {
        let reminder = '';
        str.split('\n').forEach((v, i, splits) => {
            if (i < splits.length - 1) {
                v && (this.logOutput || isErrorType) && (isErrorType && isErrorWithoutWarning(v) ? logger.error({label: this.loggerLabel, message: v}) : logger.debug({label: this.loggerLabel, message: v}));
                if (this.content.length > this.bufferSize) {
                    this.content.shift();
                }
                this.content.push(v);
                if (isErrorType && v.trim()) {
                    if (this.errorLines.length >= this.bufferSize) {
                        this.errorLines.shift();
                    }
                    this.errorLines.push(v.trim());
                }
            } else {
                reminder = v;
            }
        });
        return reminder;
    }
    push(str, isErrorType) {
        if (str) {
            this.output = this.log(this.output + str, isErrorType) || '';
        }
    }
    flush() {
        this.log(this.output + '\n');
    }
}

module.exports = {
    'exec': (cmd, args, options) => {
        // log: false keeps the command quiet: no banner (its arguments can hold secrets) and no output lines.
        if (!options || options.log !== false) {
            logger.info({
                label: loggerLabel,
                message: `
        \x1b[1;34m    ╔════════════════════════════════════╗
            ║ Executing: ${cmd} ${(args && args.join(' '))}
            ╚════════════════════════════════════╝\x1b[0m
            `
            });
        }

        const outputPipe = new OutputPipe(100, options && options.log, cmd.substr(cmd.lastIndexOf('/') + 1));
        const spawn = execa(cmd, args, {...options, env:{...process.env, FORCE_COLOR:'1'}});
        spawn.stdout.on('data', (data) => {
            outputPipe.push(String.fromCharCode.apply(null, new Uint16Array(data)));
        });
        spawn.stderr.on('data', (data) => {
            outputPipe.push(String.fromCharCode.apply(null, new Uint16Array(data)), true);
        });
        return new Promise((resolve, reject) => {
            spawn.on('close', code => {
                outputPipe.flush();
                if (code == 0) {
                    resolve(outputPipe.content);
                } else {
                    reject(new ExecError(describeCommand(cmd, args, options), code, outputPipe.errorLines));
                }
            });
        });
    }
};
