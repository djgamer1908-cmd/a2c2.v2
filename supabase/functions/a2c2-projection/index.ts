import { createClient } from "npm:@supabase/supabase-js@2.49.1";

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
function randomHex(bytes = 32) {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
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
        return json({ careerId: null, matchPercent: null });
      }
      return json({ careerId: session.career_id, matchPercent: session.match_percent, updatedAt: session.updated_at });
    }

    if (action === "publish_global" || action === "clear_global") {
      const isClear = action === "clear_global";
      const careerId = body.careerId;
      const matchPercent = body.matchPercent;
      if (!isClear && (!allowedCareers.has(careerId) || !Number.isInteger(matchPercent) ||
          matchPercent < 0 || matchPercent > 100)) {
        return json({ error: "Invalid projection event" }, 400);
      }
      const now = new Date();
      const { data: updatedRows, error: updateError } = await admin.from("projection_sessions")
        .update({
          career_id: isClear ? null : careerId,
          match_percent: isClear ? null : matchPercent,
          updated_at: now.toISOString(),
          expires_at: new Date(now.getTime() + 3650 * 24 * 60 * 60 * 1000).toISOString(),
        })
        .eq("id", globalRoomId)
        .select("id");
      if (updateError) throw updateError;
      if (!updatedRows?.length) return json({ error: "Shared projection room is not initialized" }, 503);

      const channel = admin.channel(globalTopic, { config: { private: false } });
      const subscribed = await new Promise<string>((resolve) => channel.subscribe((status) => resolve(status)));
      if (subscribed !== "SUBSCRIBED") {
        await admin.removeChannel(channel);
        return json({ error: "Public projection channel could not be reached", persisted: true }, 503);
      }
      await channel.send({
        type: "broadcast",
        event: isClear ? "projection_clear" : "career_result",
        payload: isClear ? {} : { careerId, matchPercent, updatedAt: now.toISOString() },
      });
      await admin.removeChannel(channel);
      return json({ ok: true, persisted: true });
    }

    if (action === "create") {
      const roomId = crypto.randomUUID();
      const presenterToken = randomHex(32);
      const displayToken = randomHex(32);
      const { error } = await admin.from("projection_sessions").insert({
        id: roomId,
        presenter_token_hash: await sha256(presenterToken),
        display_token_hash: await sha256(displayToken),
        expires_at: new Date(Date.now() + 3650 * 24 * 60 * 60 * 1000).toISOString(),
      });
      if (error) throw error;
      return json({ roomId, presenterToken, displayToken });
    }

    if (action === "publish") {
      const { roomId, presenterToken, careerId, matchPercent } = body;
      if (typeof roomId !== "string" || typeof presenterToken !== "string" ||
          !allowedCareers.has(careerId) || !Number.isInteger(matchPercent) ||
          matchPercent < 0 || matchPercent > 100) {
        return json({ error: "Invalid projection event" }, 400);
      }
      const { data: session, error: lookupError } = await admin.from("projection_sessions")
        .select("id,presenter_token_hash,display_token_hash,expires_at")
        .eq("id", roomId).maybeSingle();
      if (lookupError) throw lookupError;
      if (!session || new Date(session.expires_at).getTime() < Date.now() ||
          !safeEqual(session.presenter_token_hash, await sha256(presenterToken))) {
        return json({ error: "Invalid or expired presenter session" }, 403);
      }
      const { error: updateError } = await admin.from("projection_sessions")
        .update({ career_id: careerId, match_percent: matchPercent, updated_at: new Date().toISOString() })
        .eq("id", roomId);
      if (updateError) throw updateError;

      const topic = "a2c2-projection:" + session.display_token_hash;
      const channel = admin.channel(topic, { config: { private: true } });
      const subscribed = await new Promise<string>((resolve) => channel.subscribe((status) => resolve(status)));
      if (subscribed !== "SUBSCRIBED") {
        await admin.removeChannel(channel);
        return json({ error: "Projection channel could not be reached", persisted: true }, 503);
      }
      const sent = await channel.send({
        type: "broadcast",
        event: "career_result",
        payload: { careerId, matchPercent, updatedAt: new Date().toISOString() },
      });
      await admin.removeChannel(channel);
      return json({ ok: true, persisted: true, broadcast: sent });
    }

    if (action === "read") {
      const { roomId, displayToken } = body;
      if (typeof roomId !== "string" || typeof displayToken !== "string") {
        return json({ error: "Invalid display session" }, 400);
      }
      const { data: session, error } = await admin.from("projection_sessions")
        .select("id,display_token_hash,career_id,match_percent,expires_at")
        .eq("id", roomId).maybeSingle();
      if (error) throw error;
      if (!session || new Date(session.expires_at).getTime() < Date.now() ||
          !safeEqual(session.display_token_hash, await sha256(displayToken))) {
        return json({ error: "Invalid or expired display session" }, 403);
      }
      return json({ careerId: session.career_id, matchPercent: session.match_percent, expiresAt: session.expires_at });
    }

    if (action === "clear") {
      const { roomId, presenterToken } = body;
      if (typeof roomId !== "string" || typeof presenterToken !== "string") {
        return json({ error: "Invalid presenter session" }, 400);
      }
      const { data: session, error } = await admin.from("projection_sessions")
        .select("id,presenter_token_hash,display_token_hash,expires_at")
        .eq("id", roomId).maybeSingle();
      if (error) throw error;
      if (!session || new Date(session.expires_at).getTime() < Date.now() ||
          !safeEqual(session.presenter_token_hash, await sha256(presenterToken))) {
        return json({ error: "Invalid or expired presenter session" }, 403);
      }
      const { error: updateError } = await admin.from("projection_sessions")
        .update({ career_id: null, match_percent: null, updated_at: new Date().toISOString() })
        .eq("id", roomId);
      if (updateError) throw updateError;
      const channel = admin.channel("a2c2-projection:" + session.display_token_hash, { config: { private: true } });
      const subscribed = await new Promise<string>((resolve) => channel.subscribe((status) => resolve(status)));
      if (subscribed === "SUBSCRIBED") {
        await channel.send({ type: "broadcast", event: "projection_clear", payload: {} });
      }
      await admin.removeChannel(channel);
      return json({ ok: true });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (error) {
    console.error("projection-session error", error);
    return json({ error: "Projection service error" }, 500);
  }
});