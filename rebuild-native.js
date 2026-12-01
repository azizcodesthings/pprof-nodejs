#!/usr/bin/env node

// Run explicitly with the application's Node.js runtime, in a build stage with
// git, npm, Python, make, a C++ compiler, and that runtime's matching headers.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const VERSION = '5.19.0';
const COMMIT = '9e1d5adb8c33a1d7b1989bae80874a83579d0368';
const packagePath = require.resolve('@datadog/pprof/package.json');
const installed = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
if (installed.version !== VERSION) {
  throw new Error(`Expected @datadog/pprof ${VERSION}; found ${installed.version}`);
}

const headers = process.env.npm_config_nodedir || path.dirname(path.dirname(process.execPath));
if (!fs.existsSync(path.join(headers, 'include/node/config.gypi'))) {
  throw new Error('Set npm_config_nodedir to the prefix containing this Node.js build\'s include/node headers.');
}
const config = JSON.parse(fs.readFileSync(path.join(headers, 'include/node/config.gypi'), 'utf8')
  .replace(/^#.*$/gm, ''));
for (const flag of ['node_module_version', 'v8_enable_pointer_compression', 'v8_enable_sandbox']) {
  if (String(config.variables[flag]) !== String(process.config.variables[flag])) {
    throw new Error(`The headers' ${flag} does not match the running Node.js build`);
  }
}

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'polarsignals-pprof-build-'));
try {
  const source = path.join(temporary, 'source');
  execFileSync('git', [
    'clone', '--depth=1', `--branch=v${VERSION}`,
    'https://github.com/DataDog/pprof-nodejs.git', source,
  ], { stdio: 'inherit' });
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: source, encoding: 'utf8',
  }).trim();
  if (commit !== COMMIT) throw new Error(`Unexpected source commit: ${commit}`);

  // The registry tarball omits native sources. Build the verified source tag
  // with its own lockfile, then retain the installed package's JS and types.
  execFileSync('npm', ['ci', '--no-audit', '--no-fund'], {
    cwd: source,
    env: { ...process.env, npm_config_nodedir: headers },
    stdio: 'inherit',
  });
  const destination = path.join(path.dirname(packagePath), 'build', 'Release');
  fs.mkdirSync(destination, { recursive: true });
  const staged = path.join(destination, `dd_pprof-${process.pid}.tmp`);
  fs.copyFileSync(path.join(source, 'build/Release/dd_pprof.node'), staged);
  fs.renameSync(staged, path.join(destination, 'dd_pprof.node'));
  console.log(`Rebuilt @datadog/pprof ${VERSION} for ${process.version} using ${headers}`);
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
