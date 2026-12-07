// =========================================================
// Edge function: log-activity
// Writes one row to crm_usage_log per automation action.
// Separate from track-click / track-feature (those stay as they are).
//
// Supabase dashboard → Edge Functions → Deploy a new function → "Via Editor"
//   Name: log-activity
//   Paste this whole file → Deploy
//   Then in the function's Details/Settings: turn OFF "Verify JWT" (Enforce JWT verification)
// =========================================================

import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const ALLOWED_ACTIONS = ["DNP", "CALL_LEAD", "OTG", "WHATSAPP_DNP"];
const ALLOWED_STATUS = ["ok", "failed"];
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Trim and cap text fields; empty → null.
function clean(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim().slice(0, max);
  return text.length ? text : null;
}

function reply(body: unknown, status = 200) {
  return Response.json(body, { status, headers: corsHeaders });
}

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return reply({ error: "Method not allowed" }, 405);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return reply({ error: "Invalid JSON" }, 400);
  }

  const action = clean(body.action, 40);
  if (!action || !ALLOWED_ACTIONS.includes(action)) {
    return reply({ error: "Invalid action" }, 400);
  }

  const status = clean(body.status, 10) ?? "ok";
  if (!ALLOWED_STATUS.includes(status)) {
    return reply({ error: "Invalid status" }, 400);
  }

  const email = clean(body.bda_email, 150)?.toLowerCase() ?? null;

  const row = {
    action,
    status,
    detail: clean(body.detail, 100),
    error: status === "failed" ? clean(body.error, 300) : null,
    bda_name: clean(body.bda_name, 100) ?? "unknown",
    bda_email: email && EMAIL_PATTERN.test(email) ? email : null,
    script_version: clean(body.script_version, 20),
  };

  const { error } = await supabase.from("crm_usage_log").insert(row);
  if (error) {
    console.error("Insert failed:", error.message);
    return reply({ error: "Could not record activity" }, 500);
  }

  return reply({ success: true });
});
