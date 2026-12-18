const fs = require('node:fs');
const path = require('node:path');

// Merge resources into the build output, preserving files already generated
// there, just as the previous rsync -a command did (without --delete).
fs.cpSync(
  path.join(__dirname, 'src', 'resources'),
  path.join(__dirname, 'dist', 'mempool', 'browser', 'resources'),
  { recursive: true, preserveTimestamps: true, verbatimSymlinks: true },
);
console.log('Copied frontend resources into dist/mempool/browser/resources');
