#!/usr/bin/env bash
# Walks through the main flow against a running stack (docker compose up):
# employee requests leave -> manager approves -> balance changes -> notification arrives via Kafka.
set -euo pipefail

API=${API:-http://127.0.0.1:3000}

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

# Monday plus `$2 - 1` days, in the week `$1` weeks after next Monday, as "START END".
week_dates() {
  node -e '
    const d = new Date(); d.setUTCHours(0, 0, 0, 0);
    d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7) + 7 * Number(process.argv[1]));
    const e = new Date(d); e.setUTCDate(d.getUTCDate() + Number(process.argv[2]) - 1);
    console.log(d.toISOString().slice(0, 10), e.toISOString().slice(0, 10));' "$1" "$2"
}
read -r FIRST _ < <(week_dates 6 1)
YEAR=${FIRST:0:4}
balance() { curl -sf "$API/balances?year=$YEAR" -H "authorization: Bearer $EMP" | field 'j.find(b=>b.policyCode==="ANNUAL")'; }

# Books `$2` days from a Monday for the user with token `$1` and prints the request.
# Re-runnable: weeks that earlier runs already booked are skipped.
book() {
  local response=$'{"message":"no free week left this year"}\n000' start end
  for week in $(seq 6 40); do
    read -r start end < <(week_dates "$week" "$2")
    [ "${end:0:4}" = "$YEAR" ] || continue
    response=$(curl -s -w '\n%{http_code}' "$API/leave-requests" -H "authorization: Bearer $1" \
      -H 'content-type: application/json' \
      -d "{\"policyId\":\"$ANNUAL\",\"startDate\":\"$start\",\"endDate\":\"$end\",\"reason\":\"Demo trip\"}")
    [ "$(tail -n1 <<<"$response")" = "201" ] && { sed '$d' <<<"$response"; return 0; }
  done
  echo "Could not book leave: $(sed '$d' <<<"$response")" >&2
  echo "(After many runs the balance runs out; 'docker compose down -v && docker compose up' resets the data.)" >&2
  return 1
}

step "Employee's ANNUAL balance for $YEAR before"
balance

step "Employee requests Monday-Wednesday leave in an upcoming week"
REQUEST=$(book "$EMP" 3)
REQUEST_ID=$(field j.id <<<"$REQUEST")
START=$(field j.startDate <<<"$REQUEST")
field '({ id: j.id, status: j.status, startDate: j.startDate, endDate: j.endDate, days: j.days })' <<<"$REQUEST"

step "Balance now shows the days as pending (reserved)"
balance

step "Employees can't approve anything (403 from the role guard)"
curl -s "$API/leave-requests/$REQUEST_ID/approve" -X POST -H "authorization: Bearer $EMP" | field j.message

step "Nobody decides their own request: the manager books a day and tries to approve it (403)"
OWN=$(book "$MGR" 1)
OWN_ID=$(field j.id <<<"$OWN")
curl -s "$API/leave-requests/$OWN_ID/approve" -X POST -H "authorization: Bearer $MGR" | field j.message
# Withdrawn again, so the manager's balance is untouched and the next run can book the same day.
curl -sf "$API/leave-requests/$OWN_ID/cancel" -X POST -H "authorization: Bearer $MGR" | field j.status

step "The employee's manager approves their request"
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
