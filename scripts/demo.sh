#!/usr/bin/env bash
# Walks through the main flow against a running stack (docker compose up):
# employee requests leave -> manager approves -> balance changes -> notification arrives via Kafka.
set -euo pipefail

API=${API:-http://localhost:3000}

# JSON helpers via node, so the script needs nothing beyond curl and the Node runtime.
# Usage: field 'j.some.path' where j is the parsed response body.
field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const v=eval(process.argv[1]);console.log(typeof v==="object"?JSON.stringify(v,null,2):v)})' "$1"; }
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

login() {
  curl -sf "$API/auth/login" -H 'content-type: application/json' \
    -d "{\"email\":\"$1\",\"password\":\"demo1234\"}" | field j.accessToken
}

step "Log in as employee (An Vo) and manager (Duc Pham)"
EMP=$(login employee@example.com)
MGR=$(login manager@example.com)
echo "ok"

ANNUAL=$(curl -sf "$API/leave-policies" -H "authorization: Bearer $EMP" | field 'j.find(p=>p.code==="ANNUAL").id')

# Monday-to-Wednesday of the week `$1` weeks after next Monday, as "START END".
week_dates() {
  node -e '
    const d = new Date(); d.setUTCHours(0, 0, 0, 0);
    d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7) + 7 * Number(process.argv[1]));
    const e = new Date(d); e.setUTCDate(d.getUTCDate() + 2);
    console.log(d.toISOString().slice(0, 10), e.toISOString().slice(0, 10));' "$1"
}
read -r FIRST _ < <(week_dates 6)
YEAR=${FIRST:0:4}
balance() { curl -sf "$API/balances?year=$YEAR" -H "authorization: Bearer $EMP" | field 'j.find(b=>b.policyCode==="ANNUAL")'; }

step "Employee's ANNUAL balance for $YEAR before"
balance

step "Employee requests Monday-Wednesday leave in an upcoming week"
# Re-runnable: if an earlier run already booked that week, try the next one.
RESPONSE=$'{"message":"no free week left this year"}\n000'
for week in $(seq 6 40); do
  read -r START END < <(week_dates "$week")
  [ "${END:0:4}" = "$YEAR" ] || continue
  RESPONSE=$(curl -s -w '\n%{http_code}' "$API/leave-requests" -H "authorization: Bearer $EMP" \
    -H 'content-type: application/json' \
    -d "{\"policyId\":\"$ANNUAL\",\"startDate\":\"$START\",\"endDate\":\"$END\",\"reason\":\"Demo trip\"}")
  [ "$(tail -n1 <<<"$RESPONSE")" = "201" ] && break
done
REQUEST=$(sed '$d' <<<"$RESPONSE")
if [ "$(tail -n1 <<<"$RESPONSE")" != "201" ]; then
  echo "Could not book leave: $REQUEST" >&2
  echo "(After many runs the balance runs out; 'docker compose down -v && docker compose up' resets the data.)" >&2
  exit 1
fi
REQUEST_ID=$(field j.id <<<"$REQUEST")
field '({ id: j.id, status: j.status, startDate: j.startDate, endDate: j.endDate, days: j.days })' <<<"$REQUEST"

step "Balance now shows the days as pending (reserved)"
balance

step "The employee can't approve it (403); their manager can"
curl -s "$API/leave-requests/$REQUEST_ID/approve" -X POST -H "authorization: Bearer $EMP" | field j.message
curl -sf "$API/leave-requests/$REQUEST_ID/approve" -X POST -H "authorization: Bearer $MGR" \
  -H 'content-type: application/json' -d '{"note":"Enjoy the break"}' | field j.status

step "Balance after approval: pending -> used"
balance

step "Waiting for the notification (outbox -> Kafka -> consumer)"
for _ in $(seq 1 20); do
  NOTE=$(curl -sf "$API/notifications" -H "authorization: Bearer $EMP" \
    | field "j.items.find(n => n.type === 'leave_request.approved' && n.message.includes('$START'))?.message ?? ''")
  [ -n "$NOTE" ] && { echo "$NOTE"; exit 0; }
  sleep 1
done
echo "No notification after 20s. Is Kafka configured (KAFKA_BROKERS)? See: docker compose logs api" >&2
exit 1
