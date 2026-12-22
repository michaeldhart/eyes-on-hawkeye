#!/usr/bin/env bash
# Every check CI runs on the built site, in one command: the three check scripts, a Jekyll build with
# no warnings, the smoke test, the accessibility check and the browser tests in tests/. The Apiary build worker runs this so it can
# see a failure before it opens a pull request. CI is still the gate.
#
#   bash scripts/verify.sh
#
# Needs the gems installed (bundle install) and, for the accessibility check, once:
#   cd scripts/a11y && npm ci && npx playwright install chromium
# VERIFY_PORT changes the port of the temporary local server (default 4010).
set -euo pipefail
cd "$(dirname "$0")/.."
port="${VERIFY_PORT:-4010}"
url="http://127.0.0.1:$port"
log="$(mktemp)"
server=""
cleanup() {
  if [ -n "$server" ]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true   # keeps the shell from printing "Terminated" after a pass
  fi
  rm -f "$log"
}
trap cleanup EXIT

step() { printf '\n== %s ==\n' "$1"; }

step "Registry, Spanish and PDF checks"
python3 scripts/check_people.py
python3 scripts/check_i18n.py
python3 scripts/check_pdfs.py

step "Jekyll build"
JEKYLL_ENV=production bundle exec jekyll build --baseurl "" 2>&1 | tee "$log"
if grep -qi 'warning' "$log"; then
  echo "FAILED: the Jekyll build produced warnings"
  exit 1
fi

# A server already on the port would answer for us with some other build, so refuse to go on.
if curl -s -o /dev/null "$url/"; then
  echo "FAILED: something is already serving $url (set VERIFY_PORT to a free port)"
  exit 1
fi
python3 -m http.server "$port" --directory _site --bind 127.0.0.1 > /dev/null 2>&1 &
server=$!

step "Smoke test"
python3 scripts/smoke_test.py --base-url "$url" --retries 5 --retry-wait 1

step "Accessibility check"
(cd scripts/a11y && node check-a11y.mjs --base-url "$url")

step "Browser tests"
node scripts/a11y/run-tests.mjs --base-url "$url"

printf '\nverify: all checks passed\n'
