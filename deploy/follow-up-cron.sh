#!/usr/bin/env sh
# Calls the follow-up job (app/api/jobs/follow-ups). Meant for cron, every five minutes:
#
#   */5 * * * * /opt/advertema/deploy/follow-up-cron.sh >> /var/log/advertema-follow-up.log 2>&1
#
# It reads ONE variable, FOLLOW_UP_JOB_SECRET, from deploy/.env.production, and nothing else
# from that file. The secret goes to curl through a header file on stdin, so it is never an
# argument (visible in `ps`), never printed and never logged. What it prints is the time, the
# HTTP status and the job's own answer, which is counts only.
#
# FOLLOW_UP_URL overrides where it calls (default: the app's public address).
set -eu
cd "$(dirname "$0")"

ENV_FILE=".env.production"
URL="${FOLLOW_UP_URL:-https://app.mudrik-ai.com/api/jobs/follow-ups}"

if [ ! -f "$ENV_FILE" ]; then
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) deploy/.env.production is missing" >&2
  exit 1
fi

# The one line, its value only; quotes around the value are dropped
SECRET=$(sed -n 's/^FOLLOW_UP_JOB_SECRET=//p' "$ENV_FILE" | tail -n 1 | sed 's/^"\(.*\)"$/\1/; s/^'"'"'\(.*\)'"'"'$/\1/')
if [ -z "$SECRET" ]; then
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) FOLLOW_UP_JOB_SECRET is not set in deploy/.env.production" >&2
  exit 1
fi

# -H @- reads the header from stdin; --max-time: a run that sends many follow-ups takes minutes
RESULT=$(printf 'Authorization: Bearer %s\n' "$SECRET" | curl --silent --show-error --max-time 280 --request POST --header @- --write-out ' %{http_code}' "$URL" 2>&1) || {
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) the call failed: $RESULT" >&2
  exit 1
}
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $RESULT"
