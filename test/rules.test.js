import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPowerShellLauncherArguments,
  executeAction,
  isTemporaryWatchPath,
  matchesPattern,
} from '../chokidar-cdx.js';

test('PowerShell launcher preserves script paths and arguments with punctuation', () => {
  const scriptPath = "C:/media tools/process's file.ps1";
  const scriptArgs = [
    '-InputFile',
    'C:\\media\\You Can See Everything [YTS.GG - YTS.BZ].mkv.playtime',
    '-Operation',
    'Delete',
  ];
  const [, , launcherCommand] = buildPowerShellLauncherArguments(
    scriptPath,
    scriptArgs,
  );

  assert.equal(
    launcherCommand,
    "Start-Process -FilePath 'pwsh' -ArgumentList '-NoProfile -NoExit -File \"C:/media tools/process''s file.ps1\" -InputFile \"C:\\media\\You Can See Everything [YTS.GG - YTS.BZ].mkv.playtime\" -Operation Delete'",
  );
});

test('editor temporary files are excluded from the watcher', () => {
  assert.equal(isTemporaryWatchPath('C:/Downloads/fruit_.png.~tmp'), true);
  assert.equal(isTemporaryWatchPath('C:/Downloads/fruit.png'), false);
});

test('exclude patterns prevent matches', () => {
  const rule = {
    watch: {
      path: 'C:/tmp/watch',
      pattern: '**/*.txt',
      exclude: ['**/skip/**', '*.bak'],
    },
  };

  assert.equal(matchesPattern('C:/tmp/watch/keep.txt', rule), true);
  assert.equal(matchesPattern('C:/tmp/watch/skip/note.txt', rule), false);
  assert.equal(matchesPattern('C:/tmp/watch/archive.log', rule), false);
  assert.equal(matchesPattern('C:/tmp/watch/readme.bak', rule), false);
});

test('one rule can match files from multiple watch paths', () => {
  const rule = {
    watch: {
      path: ['C:/tmp/incoming', 'C:/tmp/archive'],
      pattern: '**/*.json',
    },
  };

  assert.equal(matchesPattern('C:/tmp/incoming/report.json', rule), true);
  assert.equal(matchesPattern('C:/tmp/archive/report.json', rule), true);
  assert.equal(matchesPattern('C:/tmp/incoming/report.txt', rule), false);
});

test('download temp files are excluded before script actions run', () => {
  const rule = {
    watch: {
      path: 'C:/Users/xq151/Downloads',
      pattern: '*',
      exclude: ['*.tmp', '*.crdownload'],
    },
  };

  assert.equal(
    matchesPattern('C:/Users/xq151/Downloads/file.tmp', rule),
    false,
  );
  assert.equal(
    matchesPattern('C:/Users/xq151/Downloads/file.crdownload', rule),
    false,
  );
  assert.equal(matchesPattern('C:/Users/xq151/Downloads/file.txt', rule), true);
});

test('excluded files do not run script actions', async () => {
  const rule = {
    name: 'any',
    watch: {
      path: 'C:/Users/xq151/Downloads',
      pattern: '*',
      exclude: ['*.tmp', '*.crdownload'],
    },
    actions: [
      {
        type: 'script',
        path: 'node -e "throw new Error(\'should not run\')"',
      },
    ],
  };

  await assert.doesNotReject(async () => {
    await executeAction(
      rule.actions[0],
      {
        filepath: 'C:/Users/xq151/Downloads/file.tmp',
        filename: 'file.tmp',
        event: 'add',
      },
      { rule, dryRun: false },
    );
  });
});

test('script actions reject non-array script arguments', async () => {
  await assert.rejects(
    executeAction(
      {
        type: 'script',
        path: './file-actions.ps1',
        'script-args': '-InputFile',
      },
      { filepath: 'C:/tmp/file.txt', filename: 'file.txt', event: 'add' },
      {
        rule: {
          name: 'invalid-script-args',
          watch: { path: 'C:/tmp', pattern: '*' },
        },
        dryRun: false,
      },
    ),
    /script-args must be an array of strings/,
  );
});
