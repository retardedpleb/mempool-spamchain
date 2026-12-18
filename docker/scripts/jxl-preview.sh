#!/bin/bash
set -euo pipefail
# Limits apply only to the decoder child, never to the API process.
ulimit -c 0
ulimit -v 524288
ulimit -t 10
exec /usr/local/libexec/spamchain-jxl-preview
