# Test log-activity after deploying it. Expected answer: {"success":true}
# → then a row with detail 'TEST' shows up in crm_usage_log.
# Delete it afterwards (SQL Editor):  delete from crm_usage_log where detail = 'TEST';
#
# EASIEST (any OS): open the CRM in Chrome → F12 → Console → paste (type "allow pasting" if asked):
#
#   fetch('https://zisxaykwhdfxvitbgsjq.supabase.co/functions/v1/log-activity', {
#     method: 'POST',
#     headers: { 'Content-Type': 'application/json' },
#     body: JSON.stringify({ action: 'DNP', detail: 'TEST', status: 'ok', bda_name: 'Test User', bda_email: 'test@example.com', script_version: 'test' })
#   }).then(r => r.json()).then(console.log)
#
# WINDOWS Command Prompt (cmd):
#
#   curl -X POST "https://zisxaykwhdfxvitbgsjq.supabase.co/functions/v1/log-activity" -H "Content-Type: application/json" -d "{\"action\":\"DNP\",\"detail\":\"TEST\",\"status\":\"ok\",\"bda_name\":\"Test User\",\"bda_email\":\"test@example.com\",\"script_version\":\"test\"}"
#
# MAC / LINUX terminal:

curl -X POST 'https://zisxaykwhdfxvitbgsjq.supabase.co/functions/v1/log-activity' \
  -H 'Content-Type: application/json' \
  -d '{"action":"DNP","detail":"TEST","status":"ok","bda_name":"Test User","bda_email":"test@example.com","script_version":"test"}'
