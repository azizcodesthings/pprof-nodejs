import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { test } from 'node:test';
import datadog from '@datadog/pprof';
import { Profile } from 'pprof-format';
import profiler from '../index.js';

function decodeProfile(encoded) {
  const profile = Profile.decode(gunzipSync(encoded));
  const names = profile.sampleType.map(type => profile.stringTable.strings[Number(type.type)]);
  for (const name of ['inuse_objects', 'inuse_space']) {
    const index = names.indexOf(name);
    assert.ok(index >= 0, `Missing sample type: ${name}`);
    assert.ok(profile.sample.some(sample => Number(sample.value[index]) > 0));
  }
  return profile;
}

test('collects live object counts and bytes as gzipped pprof', async () => {
  profiler.heapProfiler.start(1024, 64);
  try {
    const retained = Array.from({ length: 4096 }, () => new Array(256).fill(42));
    const profile = decodeProfile(await profiler.heapProfiler.encodedProfile());
    assert.ok(profile.function.some(fn =>
      profile.stringTable.strings[Number(fn.filename)].endsWith('heap-profiler.test.mjs')));
    assert.equal(retained.length, 4096);
  } finally {
    profiler.heapProfiler.stop();
  }
});

test('preserves bundle debug IDs and local source-map resolution', async () => {
  const filename = fileURLToPath(new URL('./fixtures/bundle.cjs', import.meta.url));
  const root = {
    name: '(root)', scriptName: '', children: [{
      name: 'bundledAllocation', scriptName: filename, scriptId: 1,
      lineNumber: 1, columnNumber: 1, children: [],
      allocations: [{ sizeBytes: 64, count: 32 }],
    }], allocations: [],
  };
  const remote = decodeProfile(await profiler.encodedProfileFromTree(root));
  const mapping = remote.mapping.find(item =>
    remote.stringTable.strings[Number(item.buildId)] === '12345678-1234-4234-8234-123456789abc');
  assert.ok(mapping);
  assert.equal(remote.stringTable.strings[Number(mapping.filename)], 'v8js');
  const bundled = remote.function.find(fn =>
    remote.stringTable.strings[Number(fn.name)] === 'bundledAllocation:L#1:C#1');
  assert.ok(bundled);
  assert.ok(remote.location.some(loc => loc.mappingId === mapping.id &&
    loc.line.some(line => line.functionId === bundled.id)));

  const local = decodeProfile(await profiler.encodedProfileFromTree(root, {
    localSourceMapRoots: [fileURLToPath(new URL('./fixtures/', import.meta.url))],
  }));
  assert.ok(local.function.some(fn =>
    local.stringTable.strings[Number(fn.name)] === 'originalAllocation' &&
    local.stringTable.strings[Number(fn.filename)].endsWith('original.js')));
  assert.equal(local.mapping.length, 0);
});

test('destroys local source-map consumers after successful and failed profiles', async t => {
  const consumers = [];
  const create = datadog.SourceMapper.create;
  t.mock.method(datadog.SourceMapper, 'create', async (...args) => {
    const mapper = await create(...args);
    for (const { mapConsumer } of mapper.infoMap.values()) {
      consumers.push(t.mock.method(mapConsumer, 'destroy'));
    }
    return mapper;
  });
  const options = {
    localSourceMapRoots: [fileURLToPath(new URL('./fixtures/', import.meta.url))],
  };
  profiler.heapProfiler.start(1024, 64);
  try {
    await profiler.heapProfiler.encodedProfile(options);
  } finally {
    profiler.heapProfiler.stop();
  }
  await assert.rejects(profiler.heapProfiler.encodedProfile(options), /not enabled/);
  const root = { name: '(root)', scriptName: '', children: [], allocations: [] };
  await profiler.encodedProfileFromTree(root, options);
  await profiler.encodedProfileFromTree(root, options);
  const failure = new Error('conversion failed');
  t.mock.method(datadog.heap, 'convertProfile', () => { throw failure; });
  await assert.rejects(profiler.encodedProfileFromTree(root, options), failure);
  assert.equal(consumers.length, 5);
  for (const destroy of consumers) assert.equal(destroy.mock.callCount(), 1);
});

test('uploads a heap profile after a synchronous allocation loop exhausts the heap', {
  timeout: 30000,
}, async t => {
  let resolveUpload;
  const uploaded = new Promise(resolve => { resolveUpload = resolve; });
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      res.end();
      resolveUpload({ path: req.url, body: Buffer.concat(chunks) });
    });
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}/api/parca/profilestore`;
  const child = spawn(process.execPath, [
    '--max-old-space-size=32',
    fileURLToPath(new URL('./fixtures/oom.cjs', import.meta.url)),
    endpoint,
  ], {
    env: { ...process.env, POLARSIGNALS_TOKEN: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(() => child.kill());
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [code, signal] = await once(child, 'exit');
  assert.ok(signal === 'SIGABRT' || code === 134, stderr);
  assert.match(stderr, /heap out of memory/);
  const upload = await uploaded;
  assert.equal(upload.path, '/api/parca/profilestore/profiles/writeraw');
  const payload = JSON.parse(upload.body.toString());
  assert.deepEqual(payload.series[0].labels.labels, [
    { name: '__name__', value: 'memory' },
    { name: 'service', value: 'oom-regression-test' },
  ]);
  const profile = decodeProfile(Buffer.from(payload.series[0].samples[0].raw_profile, 'base64'));
  assert.ok(profile.function.some(fn => profile.stringTable.strings[Number(fn.name)] === 'leak'));
});
