# @polarsignals/pprof

Node.js profiling library that automatically uploads heap profiles to Polar Signals.

## Installation

```bash
npm install @polarsignals/pprof
```

## Node.js versions and pointer compression

Heap profiling and near-OOM uploads are tested on Node.js 22 and 26. Builds
with V8 pointer compression need a native profiler compiled against that exact
Node.js build. The npm package's stock Node.js prebuilds are ABI-incompatible
and can crash when used with pointer compression.

`@datadog/pprof` is pinned to 5.19.0 because 5.20.0 introduces an
OpenTelemetry context integration that rejects pointer-compressed V8 layouts.
Keep the pin until that integration supports this layout or can be disabled.

For [Node Caged](https://github.com/platformatic/node-caged), run this package's
explicit rebuild command in a build stage. It fetches and verifies the pinned
Datadog source commit, installs its locked build dependencies, and compiles
against the image's own headers. Datadog's npm tarball omits native sources,
so `npm rebuild` alone is insufficient:

```dockerfile
FROM platformatic/node-caged:26.13.0-slim AS deps
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ git
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci && node node_modules/@polarsignals/pprof/rebuild-native.js

FROM platformatic/node-caged:26.13.0-slim
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
CMD ["node", "index.js"]
```

For other custom Node.js builds, run the command with that runtime's `node`
and `npm` on `PATH`, and set `npm_config_nodedir` to the prefix containing its
`include/node` headers and configuration. The rebuild runs only when invoked
explicitly; it is not an install hook.
Rebuild whenever the Node.js version or V8 build configuration changes; do not
copy a native binary from a stock Node.js build.

## Usage

```javascript
const { heapProfiler, monitorOutOfMemory } = require('@polarsignals/pprof');

// Start heap profiling
heapProfiler.start(512 * 1024, 64); // 512KB sampling, stack depth 64

// Monitor for out-of-memory events and auto-upload profiles
monitorOutOfMemory({
  exportOptions: {
    labels: { service: 'my-app', version: '1.0.0' },
  },
});

// Resolve frames locally against .map files; skips server-side resolution.
const profile = await heapProfiler.encodedProfile({
  localSourceMapRoots: [process.cwd()],
});
```

`endpoint`, `projectId`, and `token` fall back to `POLARSIGNALS_SERVER_URL`,
`POLARSIGNALS_PROJECT_ID`, and `POLARSIGNALS_TOKEN` env vars respectively, so
typical deployments don't need to set them in code.

## `exportOptions`

| Field        | Type                     | Default                                              | Description                                                                                                                                       |
| ------------ | ------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field                 | Type                     | Default                                              | Description                                                                                                                                       |
| --------------------- | ------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `endpoint`            | `string`                 | `https://api.polarsignals.com/api/parca/profilestore` | Profile-store base URL.                                                                                                                           |
| `projectId`           | `string`                 | `$POLARSIGNALS_PROJECT_ID`                           | Polar Signals project UUID.                                                                                                                       |
| `labels`              | `Record<string, string>` | —                                                    | Extra series labels attached to the profile (e.g. `service`, `version`).                                                                          |
| `headers`             | `Record<string, string>` | —                                                    | Extra HTTP headers added to the upload request.                                                                                                   |
| `timeout`             | `number`                 | `30000`                                              | Request timeout in ms.                                                                                                                            |
| `localSourceMapRoots` | `string[]`               | —                                                    | If set, the OOM upload-worker resolves frames against `.map` files in these dirs and skips server-side resolution. The same option is available on `heapProfiler.encodedProfile` — see below. |

The bearer token is read exclusively from `POLARSIGNALS_TOKEN` env var.

## `heapProfiler.encodedProfile(options?)`

Returns a gzipped pprof Buffer for ad-hoc serving (e.g. a `/debug/pprof/allocs` endpoint).

Local source-map consumers are destroyed after each profile, including when
collection or encoding fails, to release their WASM allocations between scrapes.

| Field                 | Type       | Default | Description                                                                                                                                                                                                                          |
| --------------------- | ---------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `localSourceMapRoots` | `string[]` | —       | If set, the lib walks these directories for `.map` files and resolves frames locally at encode time, skipping server-side resolution. If omitted, frames are encoded for server-side resolution. |

## Features

- Automatic heap profile collection
- Out-of-memory monitoring with automatic profile upload
- Background upload process to ensure profiles are saved even during crashes
- Configurable labels for profile metadata
