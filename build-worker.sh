#!/bin/sh
# Bundle worker.js into dist-pages/_worker.js for Cloudflare Pages
# advanced mode. Uses wrangler's bundler so Node builtins resolve the
# way the Workers runtime expects. No account or login needed for a
# dry run bundle.
set -e
cd "$(dirname "$0")"
rm -rf dist-bundle
WRANGLER="${WRANGLER:-npx wrangler}"
$WRANGLER deploy --dry-run --outdir dist-bundle
rm -rf dist-pages
mkdir -p dist-pages
cp dist-bundle/worker.js dist-pages/_worker.js
# wrangler emits the imported page as its own text module next to the
# worker. It has to ship inside the bundle, not as a static asset.
for f in dist-bundle/*.html; do cp "$f" dist-pages/; done
cp public/index.html dist-pages/index.html
cp docs/snapsplit-demo-90s.mp4 dist-pages/snapsplit-demo-90s.mp4
cp public/og.png dist-pages/og.png
cp public/qr.js dist-pages/qr.js
cp public/passkey-kit.js dist-pages/passkey-kit.js
echo "built dist-pages/_worker.js"
