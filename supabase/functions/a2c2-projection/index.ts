import { createClient } from "npm:@supabase/supabase-js@2.120.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

const allowedCareers = new Set([
  "engineering", "technology", "healthcare", "business", "design",
  "teaching", "research", "government", "psychology", "innovation",
]);

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: corsHeaders });
}

const url = Deno.env.get("SUPABASE_URL")!;
const secretKeysRaw = Deno.env.get("SUPABASE_SECRET_KEYS");
const secretKey = secretKeysRaw
  ? JSON.parse(secretKeysRaw).default
  : Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!url || !secretKey) throw new Error("Missing Supabase server credentials");
const admin = createClient(url, secretKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const body = await req.json();
    const action = body?.action;

    const globalRoomId = "a2c2a2c2-0000-4000-8000-000000000001";
    const globalTopic = "a2c2-projection:public-global";

    if (action === "read_alignment") {
      const { data: session, error } = await admin.from("projection_sessions")
        .select("calibration")
        .eq("id", globalRoomId)
        .maybeSingle();
      if (error) throw error;
      return json({ calibration: session?.calibration ?? null });
    }

    if (action === "save_alignment") {
      const masterKey = body?.masterKey;
      if (typeof masterKey !== "string" || masterKey.length < 1 || masterKey.length > 512) {
        return json({ error: "Invalid master save code" }, 401);
      }
      const { data: session, error: readError } = await admin.from("projection_sessions")
        .select("presenter_token_hash")
        .eq("id", globalRoomId)
        .maybeSingle();
      if (readError) throw readError;
      if (!session?.presenter_token_hash) {
        return json({ error: "Master alignment is not configured" }, 503);
      }
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(masterKey));
      const suppliedHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      if (suppliedHash !== session.presenter_token_hash) {
        return json({ error: "Incorrect master save code" }, 401);
      }
      const calibration = body?.calibration;
      const points = calibration?.points;
      const validPoints = Array.isArray(points) && (
        points.length === 0 ||
        (points.length === 4 && points.every((point: any) =>
          point && Number.isFinite(point.x) && Number.isFinite(point.y) &&
          point.x >= -0.25 && point.x <= 1.25 && point.y >= -0.25 && point.y <= 1.25
        ))
      );
      if (!calibration || typeof calibration !== "object" || !validPoints) {
        return json({ error: "Invalid alignment calibration" }, 400);
      }
      const { error: saveError } = await admin.from("projection_sessions")
        .update({ calibration, updated_at: new Date().toISOString() })
        .eq("id", globalRoomId);
      if (saveError) throw saveError;
      return json({ ok: true });
    }

    if (action === "read_global") {
      const { data: session, error } = await admin.from("projection_sessions")
        .select("career_id,match_percent,updated_at,expires_at")
        .eq("id", globalRoomId).maybeSingle();
      if (error) throw error;
      if (!session || new Date(session.expires_at).getTime() < Date.now()) {
        return json({ careerCode: null, matchPercent: null });
      }
      return json({ careerCode: session.career_id, matchPercent: session.match_percent, updatedAt: session.updated_at });
    }

    if (action === "publish_global" || action === "clear_global") {
      const isClear = action === "clear_global";
      const careerCode = body.careerCode;
      const matchPercent = body.matchPercent;
      if (!isClear && (typeof careerCode !== "string" || !allowedCareers.has(careerCode) || !Number.isInteger(matchPercent) ||
          matchPercent < 0 || matchPercent > 100)) {
        return json({ error: "Invalid projection event" }, 400);
      }
      const now = new Date();
      const { data: updatedRows, error: updateError } = await admin.from("projection_sessions")
        .update({
          career_id: isClear ? null : careerCode,
          match_percent: isClear ? null : matchPercent,
          updated_at: now.toISOString(),
          expires_at: new Date(now.getTime() + 3650 * 24 * 60 * 60 * 1000).toISOString(),
        })
        .eq("id", globalRoomId)
        .select("id");
      if (updateError) throw updateError;
      if (!updatedRows?.length) return json({ error: "Shared projection room is not initialized" }, 503);

      // Send the broadcast over Supabase's HTTP endpoint. Creating a WebSocket
      // subscription for every result added a join handshake and could leave the
      // Edge Function waiting when the subscription status never arrived.
      const channel = admin.channel(globalTopic, { config: { private: false } });
      try {
        const broadcastResult = await channel.httpSend(
          isClear ? "projection_clear" : "career_result",
          isClear ? {} : { careerCode, matchPercent, updatedAt: now.toISOString() },
        );
        if (!broadcastResult.success) {
          console.error("Projection Realtime broadcast was not accepted", {
            status: broadcastResult.status,
            error: broadcastResult.error,
          });
          return json({
            error: "Projection was saved, but Realtime delivery failed",
            persisted: true,
          }, 502);
        }
      } finally {
        await admin.removeChannel(channel);
      }
      return json({ ok: true, persisted: true });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (error) {
    console.error("projection-session error", error);
    return json({ error: "Projection service error" }, 500);
  }
});