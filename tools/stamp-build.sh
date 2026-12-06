#!/bin/sh
# Stamp a new BUILD id into service-worker.js. Run before committing app
# changes, so installed copies of Achieved (including the iPhone Home Screen
# app) detect the new version and update themselves:
#   sh tools/stamp-build.sh && git add -A && git commit -m "..." && git push
set -e
cd "$(dirname "$0")/.."
build=$(date -u +%Y%m%d-%H%M%S)
sed -i.bak "s/^const BUILD = '[^']*';/const BUILD = '$build';/" service-worker.js
rm -f service-worker.js.bak
grep -q "^const BUILD = '$build';" service-worker.js || { echo "Could not stamp BUILD in service-worker.js" >&2; exit 1; }
echo "Achieved build $build"
