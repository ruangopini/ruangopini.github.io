import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-hub-signature-256", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { ...cors, "Content-Type": "application/json" } });
const env = (k: string) => Deno.env.get(k) || "";
const supabase = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const safe = (v: unknown, n = 4000) => String(v ?? "").trim().slice(0, n);
const normalize = (s: string) => s.toLocaleLowerCase("id-ID").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

async function verifySignature(raw: string, signature: string): Promise<boolean> {
  const secret = env("WHATSAPP_APP_SECRET");
  if (!secret || !signature.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  const hex = [...digest].map(b => b.toString(16).padStart(2, "0")).join("");
  const expected = `sha256=${hex}`;
  if (expected.length !== signature.length) return false;
  let diff = 0; for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

async function sendText(to: string, body: string) {
  const phoneId = env("WHATSAPP_PHONE_NUMBER_ID"), token = env("WHATSAPP_ACCESS_TOKEN");
  if (!phoneId || !token) throw new Error("WhatsApp Cloud API credentials belum dikonfigurasi.");
  const r = await fetch(`https://graph.facebook.com/${env("WHATSAPP_GRAPH_VERSION") || "v27.0"}/${phoneId}/messages`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, type: "text", text: { preview_url: false, body: body.slice(0, 4000) } }) });
  if (!r.ok) throw new Error(`WhatsApp API ${r.status}: ${(await r.text()).slice(0, 700)}`);
  return await r.json();
}

function isWithinHours(start: string, end: string, timezone: string): boolean {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: timezone || "Asia/Jakarta", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const now = Number(parts.find(p => p.type === "hour")?.value || 0) * 60 + Number(parts.find(p => p.type === "minute")?.value || 0);
  const toMin = (v: string) => { const [h, m] = v.split(":").map(Number); return h * 60 + m; };
  const a = toMin(start), b = toMin(end);
  return a <= b ? now >= a && now < b : now >= a || now < b;
}

async function matchFaq(message: string): Promise<string | null> {
  const { data } = await supabase.from("whatsapp_faq").select("keywords,answer").eq("is_active", true).order("sort_order");
  const text = normalize(message);
  for (const item of data || []) {
    const terms = (item.keywords || []).map((x: string) => normalize(x)).filter(Boolean);
    if (terms.some((term: string) => text.includes(term) || term.split(" ").every((w: string) => text.includes(w)))) return item.answer;
  }
  return null;
}

async function askAI(message: string): Promise<string | null> {
  const key = env("OPENAI_API_KEY"); if (!key) return null;
  const r = await fetch("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: env("OPENAI_MODEL") || "gpt-4.1-mini", temperature: 0.2, max_tokens: 260, messages: [
    { role: "system", content: "Anda adalah petugas layanan pelanggan RUANG OPINI, media informasi dan opini yang fokus pada pendidikan Indonesia. Jawab dalam bahasa Indonesia, ramah, singkat, faktual, dan tidak mengarang. Jangan mengaku sebagai manusia. Jangan menjanjikan publikasi, kerja sama, atau keputusan redaksi. Jika pertanyaan memerlukan keputusan redaksi, data pribadi, keluhan serius, atau informasi yang tidak tersedia, arahkan agar ditangani petugas manusia. Jangan meminta password, OTP, atau data sensitif." },
    { role: "user", content: message.slice(0, 1800) }
  ] }) });
  if (!r.ok) return null;
  const d = await r.json(); return safe(d.choices?.[0]?.message?.content, 1500) || null;
}

async function processMessage(msg: any, contact: any, settings: any) {
  const waId = safe(msg.from, 40), msgId = safe(msg.id, 200), type = safe(msg.type, 30);
  if (!waId || !msgId) return;
  const body = type === "text" ? safe(msg.text?.body, 4000) : `[Pesan ${type} diterima]`;
  const { data: prior } = await supabase.from("whatsapp_conversations").select("id,status").eq("wa_id", waId).maybeSingle();
  const { data: conv, error: convErr } = await supabase.from("whatsapp_conversations").upsert({ wa_id: waId, display_name: safe(contact?.profile?.name, 120) || null, last_message_at: new Date().toISOString() }, { onConflict: "wa_id" }).select("id").single();
  if (convErr) throw convErr;
  const { error: msgErr } = await supabase.from("whatsapp_messages").insert({ conversation_id: conv.id, wa_message_id: msgId, direction: "inbound", message_type: type, message_text: body });
  if (msgErr) { if (String(msgErr.code) === "23505") return; throw msgErr; }

  if (!settings?.service_enabled || prior?.status === "waiting_admin") return;
  if (!prior && settings.welcome_message) {
    await sendText(waId, settings.welcome_message);
    await supabase.from("whatsapp_messages").insert({ conversation_id: conv.id, direction: "outbound", message_type: "text", message_text: settings.welcome_message, response_mode: "system" });
    if (type !== "text" || !body) return;
  }
  if (!isWithinHours(String(settings.service_start).slice(0, 5), String(settings.service_end).slice(0, 5), settings.timezone)) {
    const out = await sendText(waId, settings.after_hours_message);
    await supabase.from("whatsapp_messages").insert({ conversation_id: conv.id, direction: "outbound", message_type: "text", message_text: settings.after_hours_message, response_mode: "system" });
    return;
  }
  if (type !== "text" || !body) return;

  let answer = await matchFaq(body), mode = "faq";
  if (!answer && settings.ai_enabled && !settings.quota_saving_mode && env("OPENAI_API_KEY")) {
    const { data: allowed, error } = await supabase.rpc("whatsapp_consume_ai_quota", { p_wa_id: waId, p_daily_limit: Number(settings.daily_ai_limit) || 0, p_number_limit: Number(settings.per_number_daily_limit) || 0 });
    if (!error && allowed) { answer = await askAI(body); if (answer) mode = "ai"; }
  }
  if (!answer) { answer = settings.fallback_message; mode = "fallback"; }
  await sendText(waId, answer);
  await supabase.from("whatsapp_messages").insert({ conversation_id: conv.id, direction: "outbound", message_type: "text", message_text: answer, response_mode: mode });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method === "GET") {
    const url = new URL(req.url), mode = url.searchParams.get("hub.mode"), token = url.searchParams.get("hub.verify_token"), challenge = url.searchParams.get("hub.challenge");
    if (mode === "subscribe" && token && token === env("WHATSAPP_VERIFY_TOKEN")) return new Response(challenge || "", { status: 200 });
    return new Response("Forbidden", { status: 403 });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const raw = await req.text();
  if (!await verifySignature(raw, req.headers.get("x-hub-signature-256") || "")) return json({ error: "Invalid webhook signature" }, 401);
  let payload: any; try { payload = JSON.parse(raw); } catch { return json({ error: "Invalid JSON" }, 400); }
  try {
    const { data: settings, error } = await supabase.from("whatsapp_service_settings").select("*").eq("id", 1).single();
    if (error) throw error;
    for (const entry of payload.entry || []) for (const change of entry.changes || []) {
      if (change.field !== "messages") continue;
      const value = change.value || {};
      for (const msg of value.messages || []) await processMessage(msg, (value.contacts || []).find((c: any) => c.wa_id === msg.from), settings);
    }
    return json({ ok: true });
  } catch (e) { console.error(e); return json({ error: safe((e as Error)?.message || e, 500) }, 500); }
});
