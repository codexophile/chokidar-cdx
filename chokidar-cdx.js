import chokidar from 'chokidar';
import { execFile, spawn } from 'child_process';
import { appendFile, copyFile, mkdir, rename, stat } from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { fileURLToPath, pathToFileURL } from 'url';
import { parse } from 'yaml';
import picomatch from 'picomatch';
import { stdout } from 'process';

const execFileAsync = promisify(execFile);
const projectDir = path.dirname(fileURLToPath(import.meta.url));
const defaultConfigPath = path.join(projectDir, 'rules.yaml');
const logPath = path.join(projectDir, 'chokidar-cdx.log');
const supportedEvents = new Set([
  'add',
  'change',
  'unlink',
  'addDir',
  'unlinkDir',
  'rename',
]);
const debounceTimers = new Map();
const watcherRestartInitialDelayMs = 1000;
const watcherRestartMaxDelayMs = 30000;

const args = new Set(process.argv.slice(2));
const configIndex = process.argv.indexOf('--config');
const configPath =
  configIndex >= 0 && process.argv[configIndex + 1]
    ? path.resolve(process.argv[configIndex + 1])
    : defaultConfigPath;
const dryRun = args.has('--dry-run');

function log(message, details = {}) {
  const reset = '\x1b[0m';
  const yellow = '\x1b[33m';

  const entry = JSON.stringify({
    timestamp: new Date().toISOString(),
    message,
    ...details,
  });
  console.log(yellow + entry + reset);
  appendFile(logPath, `${entry}${os.EOL}`).catch(error =>
    console.error(`Could not write log: ${error.message}`),
  );
}

function required(condition, message) {
  if (!condition) throw new Error(message);
}

function applyRuleDefaults(config) {
  if (!config || !Array.isArray(config.rules)) return config;
  for (const rule of config.rules) {
    if (!rule || typeof rule !== 'object') continue;
    rule.enabled ??= true;
    rule.events ??= ['add', 'change'];
    rule.debounce ??= 500;
    rule.conditions = {
      minSizeBytes: 0,
      ignoreInitial: true,
      ...(rule.conditions ?? {}),
    };
    rule.onError ??= 'stop';
  }
  return config;
}

function coercePatternList(value) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  return [value];
}

/**
 * Returns the configured watch paths in a consistent array form.
 *
 * @param {Object} rule Rule containing the watch configuration.
 * @returns {string[]} Configured watch paths.
 * @example
 * getRuleWatchPaths({ watch: { path: './incoming' } });
 * // ['./incoming']
 */
function getRuleWatchPaths(rule) {
  return coercePatternList(rule.watch?.path);
}

function getRuleExcludePatterns(rule) {
  const watchExclude = coercePatternList(
    rule.watch?.exclude ??
      rule.watch?.excludePatterns ??
      rule.watch?.excludePattern,
  );
  const ruleExclude = coercePatternList(
    rule.exclude ?? rule.excludePatterns ?? rule.excludePattern,
  );
  return [...watchExclude, ...ruleExclude];
}

function validateRules(config) {
  required(
    config && Array.isArray(config.rules),
    'Config must contain a rules array',
  );
  for (const [index, rule] of config.rules.entries()) {
    required(
      rule && typeof rule.name === 'string' && rule.name.length > 0,
      `Rule ${index} needs a name`,
    );
    const watchPaths = getRuleWatchPaths(rule);
    required(
      watchPaths.length > 0 &&
        watchPaths.every(
          watchPath => typeof watchPath === 'string' && watchPath,
        ),
      `Rule ${rule.name} needs one or more watch.path values`,
    );
    required(rule.watch?.pattern, `Rule ${rule.name} needs watch.pattern`);
    required(
      rule.watch?.subfolders === undefined ||
        rule.watch.subfolders === false ||
        rule.watch.subfolders === true ||
        (Number.isInteger(rule.watch.subfolders) && rule.watch.subfolders >= 0),
      `Rule ${rule.name} has invalid watch.subfolders; use false, true, or a nonnegative integer`,
    );
    const excludePatterns = getRuleExcludePatterns(rule);
    required(
      excludePatterns.every(
        pattern =>
          typeof pattern === 'string' ||
          (pattern &&
            typeof pattern === 'object' &&
            pattern.type === 'regex' &&
            typeof pattern.value === 'string'),
      ),
      `Rule ${rule.name} has invalid exclude patterns`,
    );
    required(
      Array.isArray(rule.events) && rule.events.length > 0,
      `Rule ${rule.name} needs events`,
    );
    required(
      rule.events.every(event => supportedEvents.has(event)),
      `Rule ${rule.name} contains an unsupported event`,
    );
    required(
      Array.isArray(rule.actions),
      `Rule ${rule.name} needs an actions array`,
    );
    required(
      !rule.onError ||
        ['stop', 'continue', 'retry'].includes(rule.onError) ||
        typeof rule.onError === 'object',
      `Rule ${rule.name} has invalid onError`,
    );
  }
}

function normalizeMatchPath(value) {
  return String(value ?? '').replace(/\\/g, '/');
}

export function isTemporaryWatchPath(filePath) {
  return normalizeMatchPath(filePath).toLowerCase().endsWith('.~tmp');
}

function template(value, context) {
  if (typeof value !== 'string') return value;
  return value.replace(/{{\s*([\w.]+)\s*}}/g, (_, key) =>
    String(context[key] ?? ''),
  );
}

function resolveObject(value, context) {
  if (Array.isArray(value))
    return value.map(item => resolveObject(item, context));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        resolveObject(item, context),
      ]),
    );
  return template(value, context);
}

/**
 * Tests a file path against a rule's positive and exclusion patterns.
 *
 * @param {string} filePath Candidate file path.
 * @param {Object} rule Rule containing one or more watch paths and patterns.
 * @returns {boolean} Whether the file matches the rule.
 * @example
 * matchesPattern('C:/incoming/report.json', {
 *   watch: { path: ['C:/incoming', 'C:/archive'], pattern: '*.json' },
 * });
 * // true
 */
export function matchesPattern(filePath, rule) {
  const pattern = rule.watch.pattern;
  const normalizedFilePath = normalizeMatchPath(filePath);
  const normalizedWatchPaths = getRuleWatchPaths(rule)
    .map(watchPath => normalizeMatchPath(path.resolve(watchPath)))
    .sort((left, right) => right.length - left.length);
  const matchingWatchPath = normalizedWatchPaths.find(
    watchPath =>
      normalizedFilePath === watchPath ||
      normalizedFilePath.startsWith(`${watchPath}/`),
  );
  const relativePath = matchingWatchPath
    ? normalizedFilePath.slice(matchingWatchPath.length).replace(/^\//, '')
    : path.basename(normalizedFilePath);
  const fileName = path.basename(normalizedFilePath);

  const matchesPositivePattern =
    typeof pattern === 'object' && pattern.type === 'regex'
      ? new RegExp(pattern.value).test(fileName)
      : picomatch(pattern)(relativePath) || picomatch(pattern)(fileName);

  if (!matchesPositivePattern) return false;

  const excludePatterns = getRuleExcludePatterns(rule);
  return !excludePatterns.some(excludePattern => {
    if (typeof excludePattern === 'object' && excludePattern.type === 'regex')
      return new RegExp(excludePattern.value).test(fileName);
    return (
      picomatch(excludePattern)(relativePath) ||
      picomatch(excludePattern)(fileName)
    );
  });
}

/**
 * Quotes one argument using Windows command-line parsing rules.
 *
 * @param {string} argument Argument to quote.
 * @returns {string} Argument escaped for a Windows command line.
 * @example
 * ```js
 * quoteWindowsCommandLineArgument('C:/media/Film - Copy.mkv');
 * // '"C:/media/Film - Copy.mkv"'
 * ```
 */
function quoteWindowsCommandLineArgument(argument) {
  if (argument && !/[\s"]/u.test(argument)) return argument;

  let quotedArgument = '"';
  let backslashCount = 0;
  for (const character of argument) {
    if (character === '\\') {
      backslashCount += 1;
    } else {
      quotedArgument +=
        '\\'.repeat(
          character === '"' ? backslashCount * 2 + 1 : backslashCount,
        ) + character;
      backslashCount = 0;
    }
  }
  return `${quotedArgument}${'\\'.repeat(backslashCount * 2)}"`;
}

/**
 * Builds arguments that launch a PowerShell script in a separate window.
 *
 * @param {string} scriptPath Path to the script to launch.
 * @param {string[]} scriptArgs Arguments passed to the script.
 * @returns {string[]} Arguments for the PowerShell launcher process.
 * @example
 * ```js
 * buildPowerShellLauncherArguments('./process.ps1', [
 *   '-InputFile',
 *   'C:/media/Film - Copy.mkv',
 * ]);
 * ```
 */
export function buildPowerShellLauncherArguments(scriptPath, scriptArgs) {
  const childArgumentList = [
    '-NoProfile',
    '-NoExit',
    '-File',
    scriptPath,
    ...scriptArgs,
  ]
    .map(quoteWindowsCommandLineArgument)
    .join(' ');
  const escapedArgumentList = childArgumentList.replace(/'/g, "''");
  const launcherCommand = `Start-Process -FilePath 'pwsh' -ArgumentList '${escapedArgumentList}'`;

  return ['-NoProfile', '-Command', launcherCommand];
}

function runProcess(command, commandArgs, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      ...options,
      shell: options.shell ?? false,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', data => {
      stdout += data;
    });
    child.stderr?.on('data', data => {
      stderr += data;
    });
    child.on('error', reject);
    child.on('close', exitCode =>
      exitCode === 0
        ? resolve({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode })
        : reject(
            Object.assign(
              new Error(
                stderr.trim() || `Process exited with code ${exitCode}`,
              ),
              { stdout, stderr, exitCode },
            ),
          ),
    );
  });
}

/**
 * Resolves and executes one configured action for a file event.
 *
 * @param {Object} action Action configuration from the rules file.
 * @param {Object} context File-event values used to resolve action templates.
 * @param {Object} options Execution options, including the rule and dry-run flag.
 * @returns {Promise<void>} Resolves after the action completes or is launched.
 * @example
 * ```js
 * await executeAction(
 *   {
 *     type: 'script',
 *     path: './scripts/process.ps1',
 *     'script-args': ['-InputFile', 'C:/media/Film - Copy.mkv'],
 *   },
 *   {
 *     filepath: 'C:/media/Film - Copy.mkv',
 *     filename: 'Film - Copy.mkv',
 *     event: 'unlink',
 *   },
 *   {
 *     rule: { name: 'process-media', watch: { path: 'C:/media', pattern: '*' } },
 *     dryRun: false,
 *   },
 * );
 * ```
 */
export async function executeAction(action, context, options) {
  if (options?.rule && !matchesPattern(context.filepath, options.rule)) {
    return;
  }

  const resolved = resolveObject(action, context);
  const type = resolved.type;
  if (options.dryRun) {
    log('dry-run action', { rule: options.rule.name, action: type, context });
    return;
  }
  //  MARK: Action types
  if (type === 'copy' || type === 'move') {
    const source = context.filepath;
    const destination = path.resolve(resolved.destination);
    await mkdir(path.dirname(destination), { recursive: true });
    if (type === 'copy') await copyFile(source, destination);
    else await rename(source, destination);
    context.destinationPath = destination;
  } else if (type === 'exec') {
    const result = await runProcess(resolved.command, [], {
      shell: true,
      cwd: resolved.cwd || projectDir,
    });
    context.stdout = result.stdout;
    context.exitCode = result.exitCode;
  } else if (type === 'git') {
    const result = await execFileAsync('git', ['add', context.filepath], {
      cwd: projectDir,
    });
    if (resolved.commit) {
      const commit = await execFileAsync(
        'git',
        [
          'commit',
          '-m',
          resolved.message || `auto: update ${context.filename}`,
        ],
        { cwd: projectDir },
      );
      context.commitHash =
        commit.stdout.match(/\[[^ ]+ ([a-f0-9]+)\]/)?.[1] || '';
      if (resolved.push)
        await execFileAsync('git', ['push'], { cwd: projectDir });
    }
    context.stdout = result.stdout;
  } else if (type === 'notify') {
    log(resolved.message || `File ${context.filename} updated`, {
      rule: options.rule.name,
    });
  } else if (type === 'simple-log') {
    console.log(`
      Simple log:
      -----------
      Rule name    : ${options.rule.name}
      Trigger      : ${context.event}
      Watch folder : ${getRuleWatchPaths(options.rule)
        .map(watchPath => path.resolve(watchPath))
        .join(', ')}
      File name    : ${context.filename}
    `);
  } else if (type === 'http') {
    const response = await fetch(resolved.url, {
      method: resolved.method || 'POST',
      headers: resolved.headers,
      body: resolved.body ? JSON.stringify(resolved.body) : undefined,
    });
    if (!response.ok)
      throw new Error(`HTTP request failed with ${response.status}`);
  } else if (type === 'script') {
    const scriptArgs = resolved['script-args'] ?? [];
    required(
      typeof resolved.path === 'string' && resolved.path.length > 0,
      'Script action needs a path',
    );
    required(
      Array.isArray(scriptArgs) &&
        scriptArgs.every(argument => typeof argument === 'string'),
      'Script action script-args must be an array of strings',
    );
    await runProcess(
      'pwsh',
      buildPowerShellLauncherArguments(resolved.path, scriptArgs),
      { cwd: projectDir },
    );
  } else {
    throw new Error(`Unsupported action type: ${type}`);
  }
}

async function executeStep(step, context, options) {
  if (step.parallel) {
    const results = await Promise.allSettled(
      step.parallel.map(action =>
        executeAction(action, { ...context }, options),
      ),
    );
    const failed = results.find(result => result.status === 'rejected');
    results.forEach((result, index) =>
      result.status === 'rejected'
        ? log('parallel child failed', {
            rule: options.rule.name,
            index,
            error: result.reason.message,
          })
        : log('parallel child completed', { rule: options.rule.name, index }),
    );
    if (failed) throw failed.reason;
    return;
  }
  await executeAction(step, context, options);
}

async function runRule(rule, event, filePath, additionalContext = {}) {
  if (!matchesPattern(filePath, rule)) return;
  const fileInfo = await stat(filePath).catch(() => null);
  if (
    rule.conditions?.minSizeBytes &&
    !['unlink', 'unlinkDir'].includes(event) &&
    (!fileInfo || fileInfo.size < rule.conditions.minSizeBytes)
  )
    return;
  const context = {
    filepath: filePath,
    filename: path.basename(filePath),
    dirname: path.dirname(filePath),
    event,
    timestamp: new Date().toISOString(),
    ...additionalContext,
  };
  const retry = typeof rule.onError === 'object' ? rule.onError.retry : null;
  const attempts = rule.onError === 'retry' || retry ? retry?.attempts || 3 : 1;
  const delayMs = retry?.delayMs || 0;
  for (const step of rule.actions) {
    let completed = false;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        await executeStep(step, context, { rule, dryRun });
        completed = true;
        break;
      } catch (error) {
        log('rule action failed', {
          rule: rule.name,
          attempt,
          error: error.message,
        });
        if (rule.onError === 'continue') {
          completed = true;
          break;
        }
        if (attempt < attempts)
          await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
    if (!completed) return;
  }
  log('rule completed', { rule: rule.name, event, filePath });
}

function scheduleRule(rule, event, filePath, additionalContext = {}) {
  if (
    !rule.enabled ||
    !rule.events.includes(event) ||
    !matchesPattern(filePath, rule)
  )
    return;
  const key = `${rule.name}:${path.resolve(filePath)}`;
  clearTimeout(debounceTimers.get(key));
  debounceTimers.set(
    key,
    setTimeout(() => {
      debounceTimers.delete(key);
      runRule(rule, event, path.resolve(filePath), additionalContext);
    }, rule.debounce || 0),
  );
}

function watchRule(rule) {
  const watchPaths = getRuleWatchPaths(rule).map(watchPath =>
    path.resolve(watchPath),
  );
  const subfolders = rule.watch.subfolders ?? false;
  let watcher;
  let restartTimer;
  let restartDelayMs = watcherRestartInitialDelayMs;
  const pendingUnlinks = new Map();
  const renamePairWindowMs = Math.max(rule.debounce || 0, 100);

  const scheduleUnlink = filePath => {
    const resolvedPath = path.resolve(filePath);
    const timer = setTimeout(() => {
      pendingUnlinks.delete(resolvedPath);
      if (rule.events.includes('unlink'))
        scheduleRule(rule, 'unlink', resolvedPath);
    }, renamePairWindowMs);
    pendingUnlinks.set(resolvedPath, timer);
  };

  const handleAdd = filePath => {
    const resolvedPath = path.resolve(filePath);
    const candidate = [...pendingUnlinks.keys()].find(
      oldPath =>
        path.dirname(oldPath) === path.dirname(resolvedPath) &&
        matchesPattern(oldPath, rule) &&
        matchesPattern(resolvedPath, rule),
    );
    if (candidate) {
      clearTimeout(pendingUnlinks.get(candidate));
      pendingUnlinks.delete(candidate);
      if (rule.events.includes('rename'))
        scheduleRule(rule, 'rename', resolvedPath, {
          oldFilepath: candidate,
          oldFilename: path.basename(candidate),
        });
      return;
    }
    if (rule.events.includes('add')) scheduleRule(rule, 'add', resolvedPath);
  };

  const start = () => {
    watcher = chokidar.watch(watchPaths, {
      ignoreInitial: rule.conditions?.ignoreInitial !== false,
      depth: subfolders === true ? undefined : subfolders,
      ignored: isTemporaryWatchPath,
    });
    const watcherEvents = new Set(
      rule.events.includes('rename')
        ? [...rule.events, 'add', 'unlink']
        : rule.events,
    );
    for (const event of watcherEvents) {
      if (event === 'rename') continue;
      watcher.on(event, filePath => {
        if (event === 'unlink') {
          if (rule.events.includes('rename')) scheduleUnlink(filePath);
          else scheduleRule(rule, event, filePath);
        } else if (event === 'add') {
          if (rule.events.includes('rename')) handleAdd(filePath);
          else scheduleRule(rule, event, filePath);
        } else {
          scheduleRule(rule, event, filePath);
        }
      });
    }
    watcher.on('ready', () => {
      restartDelayMs = watcherRestartInitialDelayMs;
    });
    watcher.on('error', error => {
      log('watcher error; restarting', {
        rule: rule.name,
        watchPaths,
        error: error.message,
        restartInMs: restartDelayMs,
      });
      if (restartTimer) return;
      const failedWatcher = watcher;
      const delay = restartDelayMs;
      restartDelayMs = Math.min(restartDelayMs * 2, watcherRestartMaxDelayMs);
      restartTimer = setTimeout(async () => {
        restartTimer = undefined;
        await failedWatcher.close().catch(closeError =>
          log('watcher close failed', {
            rule: rule.name,
            watchPaths,
            error: closeError.message,
          }),
        );
        start();
        log('watcher restarted', { rule: rule.name, watchPaths });
      }, delay);
    });
  };

  start();
  log('watching rule', {
    rule: rule.name,
    watchPaths,
    pattern: rule.watch.pattern,
    subfolders,
    events: rule.events,
  });
}

export async function main() {
  const { readFile } = await import('fs/promises');
  const rules = applyRuleDefaults(parse(await readFile(configPath, 'utf8')));
  validateRules(rules);
  const activeRules = rules.rules.filter(rule => rule.enabled !== false);
  required(activeRules.length > 0, 'Config contains no enabled rules');
  for (const rule of activeRules) watchRule(rule);
  log('rules engine started', { configPath, dryRun });
}

const isDirectExecution =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  main().catch(error => {
    log('rules engine stopped', { error: error.message });
    process.exitCode = 1;
  });
}
