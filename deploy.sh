#!/usr/bin/env bash
# Deploy the YNAB app to Executor Cloud.
#
#   ./deploy.sh --org <your-org-slug>                    # first time: creates the app, then deploys it
#   EXECUTOR_ORG=<slug> EXECUTOR_APP_ID=app_... ./deploy.sh   # later: deploys a new version of that app
#
# The organization is required (--org or EXECUTOR_ORG); there is no default.
#
# Needs the Executor CLI (npm i -g executor@beta) and a sign-in: run `executor apps login`
# once, or set EXECUTOR_ACCESS_TOKEN to an organization-scoped Executor token (CI).
# This script never reads, prints or uploads a YNAB token: you connect YNAB in the
# Executor dashboard after deploying.
#
# Only files committed at HEAD are uploaded: the runtime allowlist below is exported with
# `git archive`, so untracked, ignored and uncommitted files never reach the upload. The
# script refuses to run if those paths have uncommitted changes or contain symlinks, and it
# writes a package.json with runtime dependencies only (no devDependencies, no scripts).
set -euo pipefail

usage() {
  sed -n '2,8p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

ORGANIZATION="${EXECUTOR_ORG:-}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --org)
      [[ $# -ge 2 ]] || { echo "--org needs a value." >&2; exit 2; }
      ORGANIZATION="$2"
      shift 2
      ;;
    --org=*)
      ORGANIZATION="${1#--org=}"
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "${ORGANIZATION}" ]]; then
  echo "Set the Executor organization: ./deploy.sh --org <slug>, or EXECUTOR_ORG=<slug> ./deploy.sh" >&2
  exit 2
fi
if [[ ! "${ORGANIZATION}" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]]; then
  echo "The organization slug may contain only letters, digits, '-' and '_'." >&2
  exit 2
fi

APP_NAME="${EXECUTOR_APP_NAME:-YNAB}"
APP_ID="${EXECUTOR_APP_ID:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

# The only paths that are uploaded. skills/ holds the packaged agent skills (skills/<name>/SKILL.md),
# which defineApp loads because index.ts declares no explicit `skills`.
RUNTIME_PATHS=(index.ts LICENSE README.md src migrations skills)

if ! command -v executor >/dev/null 2>&1; then
  echo "The Executor CLI is not installed. Install it with: npm i -g executor@beta" >&2
  exit 1
fi
if ! git rev-parse --verify HEAD >/dev/null 2>&1; then
  echo "This must run from a git checkout with at least one commit." >&2
  exit 1
fi

echo "==> Checking that the runtime files are committed"
DIRTY="$(git status --porcelain --untracked-files=all -- "${RUNTIME_PATHS[@]}" package.json)"
if [[ -n "${DIRTY}" ]]; then
  echo "Uncommitted or untracked changes in deployable paths; commit or remove them first:" >&2
  echo "${DIRTY}" >&2
  exit 1
fi
if git ls-files -s -- "${RUNTIME_PATHS[@]}" | awk '$1 == "120000" { found = 1 } END { exit found ? 0 : 1 }'; then
  echo "A deployable path is a symlink; refusing to deploy." >&2
  exit 1
fi

PINNED="$(git show HEAD:package.json | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).dependencies.apps)')"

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

echo "==> Staging the committed runtime files (no tests, no node_modules, no dev dependencies)"
STAGE="$(mktemp -d)"
trap 'rm -rf "${STAGE}"' EXIT
git archive --format=tar HEAD -- "${RUNTIME_PATHS[@]}" | tar -x -C "${STAGE}"
if [[ -n "$(find "${STAGE}" -type l -print -quit)" ]]; then
  echo "The staged snapshot contains a symlink; refusing to deploy." >&2
  exit 1
fi
git show HEAD:package.json | node -e '
  const pkg = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const out = { name: pkg.name, version: pkg.version, private: true, description: pkg.description, license: pkg.license, type: pkg.type, dependencies: pkg.dependencies };
  require("fs").writeFileSync(process.argv[1], JSON.stringify(out, null, 2) + "\n");
' "${STAGE}/package.json"

# Refuse to upload anything that looks like a credential.
if grep -R -n -E "(Bearer [A-Za-z0-9_-]{20,}|exsec2?_[A-Za-z0-9]{8,}|-----BEGIN|[A-Za-z0-9_-]{43}=?$)" "${STAGE}" >/dev/null 2>&1; then
  echo "A staged file looks like it contains a credential; refusing to deploy." >&2
  exit 1
fi

echo "==> Staged files"
(cd "${STAGE}" && find . -type f | sort)

if [[ -z "${APP_ID}" ]]; then
  echo "==> Creating app \"${APP_NAME}\" in organization ${ORGANIZATION}"
  APP_ID="$(executor apps create --organization "${ORGANIZATION}" --name "${APP_NAME}" --files "${STAGE}" \
    | node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8")).id')"
  echo "Created ${APP_ID}. For later deploys run: EXECUTOR_ORG=${ORGANIZATION} EXECUTOR_APP_ID=${APP_ID} ./deploy.sh"
fi

echo "==> Deploying ${APP_ID}"
executor apps deploy --organization "${ORGANIZATION}" --app "${APP_ID}" --files "${STAGE}" \
  --message "Deploy $(git rev-parse --short HEAD)"

cat <<EOF

Deployed. Next:
  1. Create a YNAB personal access token: https://app.ynab.com/settings/developer
  2. Open the app's Accounts tab in https://app.executor.sh and connect YNAB with that token.
  3. Point your MCP client at https://mcp.executor.sh/mcp?elicitation_mode=browser
     so deletes wait for your approval in the browser. If the client was already
     authorized with another URL, revoke that grant and authorize again with Browser
     selected: changing the URL alone does not change an existing OAuth grant.
EOF
