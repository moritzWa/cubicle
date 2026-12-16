#!/bin/bash
# Fake op for test/paste-approval.test.ts. Logs each call (and whether it saw a
# service-account token) to $FAKE_OP_DIR/calls.log; answers per $FAKE_OP_DIR/mode.
echo "${OP_SERVICE_ACCOUNT_TOKEN:+SA} shim=${OP_SHIM_OFF:-0} $*" >> "$FAKE_OP_DIR/calls.log"
mode=$(cat "$FAKE_OP_DIR/mode" 2>/dev/null)
[ "$1" = signout ] && exit 0
if [ -n "$OP_SERVICE_ACCOUNT_TOKEN" ]; then
  # the service account sees Main only
  if [ "$1 $2" = "item list" ]; then echo '[{"id":"main1","title":"Shop login","vault":{"name":"Main"},"urls":[{"href":"https://shop.example.com"}]}]'; exit 0; fi
  echo "secret-from-service-account"; exit 0
fi
case "$mode" in
  deny) echo "[ERROR] authorization prompt dismissed, please try again" >&2; exit 1 ;;
  hang) sleep 5; exit 0 ;;
  noapp) echo "[ERROR] cannot connect to 1Password desktop app" >&2; exit 1 ;;
  sa) echo "[ERROR] this command is not supported for service accounts" >&2; exit 1 ;;
esac
if [ "$1 $2" = "item list" ]; then echo '[{"id":"bank1","title":"Bank","urls":[{"href":"https://login.bank.test"}]}]'; exit 0; fi
case "$3" in
  card1) echo '{"id":"card1","title":"Test Visa","category":"CREDIT_CARD","vault":{"name":"Finance"},"fields":[{"id":"ccnum","value":"4242 4242 4242 4242"},{"id":"cvv","value":"123"},{"id":"expiry","value":"202812"},{"id":"cardholder","value":"Sam Test"}]}' ;;
  card2) echo '{"id":"card2","title":"Shop-only card","category":"CREDIT_CARD","urls":[{"href":"https://other.example.org"}],"fields":[{"id":"ccnum","value":"4000056655665556"}]}' ;;
  bank1) echo '{"id":"bank1","title":"Bank","category":"LOGIN","vault":{"name":"Finance"},"urls":[{"href":"https://login.bank.test"}],"fields":[{"id":"username","value":"sam"},{"id":"password","value":"bankpw"}]}' ;;
  *) echo "[ERROR] isn't an item" >&2; exit 1 ;;
esac
