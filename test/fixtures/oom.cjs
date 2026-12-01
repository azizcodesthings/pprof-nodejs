const { heapProfiler, monitorOutOfMemory } = require('../../index.js');

heapProfiler.start(512 * 1024, 64);
monitorOutOfMemory({
  exportOptions: {
    endpoint: process.argv[2],
    labels: { service: 'oom-regression-test' },
  },
});

// Timers cannot run during this loop. Capturing the final profile must happen
// in V8's native near-heap-limit callback, before the process aborts.
function leak() {
  const retained = [];
  for (;;) retained.push(new Array(65536).fill(42));
}

leak();
