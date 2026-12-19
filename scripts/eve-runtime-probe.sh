#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
test "${GITHUB_REPOSITORY:-}" = everhush/AgentPlatform
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
root="$PWD"
mkdir -p evidence
bash scripts/provision-ci.sh
kubectl -n agent-platform port-forward --address 127.0.0.1 svc/agent-db-rw 15432:5432 >/tmp/eve-db-forward.log 2>&1 &
dbpid=$!
modelpid=
evepid=
cleanup() {
  if [ -n "$evepid" ]; then kill "$evepid" 2>/dev/null || true; fi
  if [ -n "$modelpid" ]; then kill "$modelpid" 2>/dev/null || true; fi
  kill "$dbpid" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap cleanup EXIT
for attempt in $(seq 1 30); do
  if (echo >/dev/tcp/127.0.0.1/15432) 2>/dev/null; then break; fi
  sleep 1
done
uri=$(kubectl -n agent-platform get secret agent-db-app -o jsonpath='{.data.uri}' | base64 -d)
export WORKFLOW_POSTGRES_URL=$(node -e 'const u = new URL(process.argv[1]); u.hostname = "127.0.0.1"; u.port = "15432"; console.log(u.href)' "$uri")
export WORKFLOW_POSTGRES_WORKER_CONCURRENCY=2 WORKFLOW_POSTGRES_MAX_POOL_SIZE=8 EVE_SCHEDULES_DISABLED=1
"$root/node_modules/.bin/bootstrap"
node tests/eve-runtime/model-fixture.ts >evidence/eve-model.log 2>&1 &
modelpid=$!
cd tests/eve-runtime
"$root/node_modules/.bin/eve" build >"$root/evidence/eve-build.log" 2>&1 || { tail -100 "$root/evidence/eve-build.log"; exit 1; }
"$root/node_modules/.bin/eve" start --host 127.0.0.1 --port 18081 >"$root/evidence/eve-runtime.log" 2>&1 &
evepid=$!
for attempt in $(seq 1 60); do
  if curl --fail --silent --max-time 2 http://127.0.0.1:18081/eve/v1/health >/dev/null; then break; fi
  sleep 1
done
node probe.ts || { tail -100 "$root/evidence/eve-runtime.log"; exit 1; }
