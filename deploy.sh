#!/usr/bin/env bash
# Deploy the YNAB app to Executor Cloud.
#
#   ./deploy.sh                      # first time: creates the app, then deploys it
#   EXECUTOR_APP_ID=app_... ./deploy.sh   # later: deploys a new version of that app
#
# Needs the Executor CLI (npm i -g executor@beta) and a sign-in: run `executor apps login`
# once, or set EXECUTOR_ACCESS_TOKEN to an organization-scoped Executor token (CI).
# This script never reads, prints or uploads a YNAB token: you connect YNAB in the
# Executor dashboard after deploying.
set -euo pipefail

ORGANIZATION="${EXECUTOR_ORGANIZATION:-momen-abdelkarim}"
APP_NAME="${EXECUTOR_APP_NAME:-YNAB}"
APP_ID="${EXECUTOR_APP_ID:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

if ! command -v executor >/dev/null 2>&1; then
  echo "The Executor CLI is not installed. Install it with: npm i -g executor@beta" >&2
  exit 1
fi

PINNED="$(node -p 'require("./package.json").dependencies.apps')"

echo "==> Typecheck and tests"
npm run --silent typecheck
npm test --silent

echo "==> Checking the host's app framework version (package.json pins apps@${PINNED})"
FRAMEWORK="$(executor apps framework 2>&1 || true)"
if ! grep -q -- "${PINNED}" <<<"${FRAMEWORK}"; then
  echo "The Executor host reports a different framework than apps@${PINNED}:" >&2
  echo "${FRAMEWORK}" >&2
  echo "Update package.json and run: npm install --save-exact apps@<version>; then rerun." >&2
  exit 1
fi

echo "==> Staging a clean snapshot (no tests, no node_modules, no dev dependencies)"
STAGE="$(mktemp -d)"
trap 'rm -rf "${STAGE}"' EXIT
cp index.ts README.md LICENSE "${STAGE}/"
cp -R src migrations "${STAGE}/"
node -e '
  const pkg = require("./package.json");
  const out = { name: pkg.name, version: pkg.version, private: true, description: pkg.description, license: pkg.license, type: pkg.type, dependencies: pkg.dependencies };
  require("fs").writeFileSync(process.argv[1], JSON.stringify(out, null, 2) + "\n");
' "${STAGE}/package.json"

# Refuse to upload anything that looks like a credential.
if grep -R -n -E "(Bearer [A-Za-z0-9_-]{20,}|exsec2?_[A-Za-z0-9]{8,}|-----BEGIN|[A-Za-z0-9_-]{43}=?$)" "${STAGE}" >/dev/null 2>&1; then
  echo "A staged file looks like it contains a credential; refusing to deploy." >&2
  exit 1
fi

if [[ -z "${APP_ID}" ]]; then
  echo "==> Creating app \"${APP_NAME}\" in organization ${ORGANIZATION}"
  APP_ID="$(executor apps create --organization "${ORGANIZATION}" --name "${APP_NAME}" --files "${STAGE}" \
    | node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8")).id')"
  echo "Created ${APP_ID}. For later deploys run: EXECUTOR_APP_ID=${APP_ID} ./deploy.sh"
fi

echo "==> Deploying ${APP_ID}"
executor apps deploy --organization "${ORGANIZATION}" --app "${APP_ID}" --files "${STAGE}" \
  --message "Deploy $(git rev-parse --short HEAD 2>/dev/null || echo snapshot)"

cat <<EOF

Deployed. Next:
  1. Create a YNAB personal access token: https://app.ynab.com/settings/developer
  2. Open the app's Accounts tab in https://app.executor.sh and connect YNAB with that token.
  3. Point your MCP client at https://mcp.executor.sh/mcp?elicitation_mode=browser
     so deletes wait for your approval in the browser.
EOF
