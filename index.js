const path = require('node:path');
const { SourceMapper, encode, heap } = require('@datadog/pprof');
const { Mapping } = require('pprof-format');
const { debugIdFor } = require('./debug-ids');

// pprof Line has no column field. Encode V8's column as a `:L#<line>:C#<col>`
// suffix on the function name via the serializer's source-mapper hook.
const COLUMN_ENCODING_SOURCE_MAPPER = {
  // Only called for frames with line > 0 and defined column (per isGeneratedLocation).
  mappingInfo(loc) {
    // Only applied to bundles with a //# debugId= marker.
    if (!loc.file || debugIdFor(loc.file) === null) return loc;
    const baseName = loc.name || 'anonymous';
    return {
      ...loc,
      name: `${baseName}:L#${loc.line}:C#${loc.column}`,
    };
  },
};

// Tag JS frames with a v8js Mapping + build_id so consumers can resolve them
// against the matching sourcemap.
function addBuildIdMappings(profile) {
  const st = profile.stringTable;
  const v8jsFilenameId = st.dedup('v8js');
  const pathToMappingId = new Map();
  let nextId = profile.mapping.length + 1;

  for (const fn of profile.function) {
    const fname = st.strings[Number(fn.filename)];
    if (!fname || pathToMappingId.has(fname)) continue;
    const debugId = debugIdFor(fname);
    if (debugId === null) continue;
    profile.mapping.push(
      new Mapping({
        id: nextId,
        filename: v8jsFilenameId,
        buildId: st.dedup(debugId),
      }),
    );
    pathToMappingId.set(fname, nextId);
    nextId++;
  }
  if (pathToMappingId.size === 0) return;

  // Assign the mapping to the correct location references.
  for (const loc of profile.location) {
    const firstLine = loc.line[0];
    if (!firstLine) continue;
    const fn = profile.function[Number(firstLine.functionId) - 1];
    if (!fn) continue;
    const mid = pathToMappingId.get(st.strings[Number(fn.filename)]);
    if (mid != null) loc.mappingId = mid;
  }
}

// Returns { mapper, injectBuildIds } depending on whether the caller wants
// local sourcemap resolution or server-side resolution.
async function pickEncodeMode(options) {
  if (options?.localSourceMapRoots) {
    return {
      mapper: await SourceMapper.create(options.localSourceMapRoots),
      injectBuildIds: false,
    };
  }
  return { mapper: COLUMN_ENCODING_SOURCE_MAPPER, injectBuildIds: true };
}

async function finalize(profile, injectBuildIds) {
  if (injectBuildIds) addBuildIdMappings(profile);
  return encode(profile);
}

async function encodedProfile(options, collect) {
  const { mapper, injectBuildIds } = await pickEncodeMode(options);
  try {
    return await finalize(await collect(mapper), injectBuildIds);
  } finally {
    if (mapper instanceof SourceMapper) {
      // source-map consumers retain WASM allocations independently of JS GC.
      for (const { mapConsumer } of mapper.infoMap.values()) mapConsumer.destroy();
      mapper.infoMap.clear();
    }
  }
}

module.exports = {
  heapProfiler: {
    ...heap,
    async encodedProfile(options) {
      return encodedProfile(options, mapper => heap.profile('', mapper));
    },
  },
  async encodedProfileFromTree(rootNode, options) {
    return encodedProfile(options, mapper => heap.convertProfile(rootNode, undefined, mapper));
  },
  monitorOutOfMemory(config = {}) {
    heap.monitorOutOfMemory(
      0,
      0,
      false,
      [
        process.execPath,
        path.join(__dirname, 'upload-worker.js'),
        JSON.stringify(config.exportOptions),
      ],
      null, // no callback, just the above export command
      0, // not async
    );
  },
};
