import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (v: unknown, status=200) => new Response(JSON.stringify(v), {status,headers:{...cors,"Content-Type":"application/json"}});
const env=(k:string)=>Deno.env.get(k)||"";
const safe=(v:unknown,n=3000)=>String(v??"").trim().slice(0,n);
const adminClient=createClient(env("SUPABASE_URL"),env("SUPABASE_ANON_KEY"),{auth:{persistSession:false}});
const service=createClient(env("SUPABASE_URL"),env("SUPABASE_SERVICE_ROLE_KEY"),{auth:{persistSession:false}});
Deno.serve(async req=>{
  if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
  if(req.method!=="POST")return json({error:"Method not allowed"},405);
  const auth=req.headers.get("authorization")||"";const token=auth.replace(/^Bearer\s+/i,"");if(!token)return json({error:"Unauthorized"},401);
  const {data:{user},error:userErr}=await adminClient.auth.getUser(token);if(userErr||!user)return json({error:"Sesi tidak valid"},401);
  const {data:profile}=await service.from("profiles").select("role,is_active").eq("id",user.id).maybeSingle();if(profile?.role!=="super_admin"||profile?.is_active!==true)return json({error:"Hanya Super Admin aktif yang dapat mengirim balasan manual"},403);
  let body:any;try{body=await req.json()}catch{return json({error:"JSON tidak valid"},400)}
  const conversationId=safe(body.conversation_id,80),text=safe(body.text,3500);if(!conversationId||!text)return json({error:"Percakapan dan isi pesan wajib diisi"},400);
  const {data:conv,error:convErr}=await service.from("whatsapp_conversations").select("id,wa_id").eq("id",conversationId).single();if(convErr||!conv)return json({error:"Percakapan tidak ditemukan"},404);
  const {data:lastInbound,error:lastErr}=await service.from("whatsapp_messages").select("created_at").eq("conversation_id",conversationId).eq("direction","inbound").order("created_at",{ascending:false}).limit(1).maybeSingle();if(lastErr)return json({error:lastErr.message},500);
  if(!lastInbound||Date.now()-new Date(lastInbound.created_at).getTime()>24*60*60*1000)return json({error:"Jendela layanan 24 jam telah berakhir. Balasan manual teks tidak dikirim; gunakan template WhatsApp yang telah disetujui Meta."},409);
  const phoneId=env("WHATSAPP_PHONE_NUMBER_ID"),waToken=env("WHATSAPP_ACCESS_TOKEN");if(!phoneId||!waToken)return json({error:"Kredensial WhatsApp Cloud API belum dikonfigurasi"},503);
  const api=await fetch(`https://graph.facebook.com/${env("WHATSAPP_GRAPH_VERSION")||"v27.0"}/${phoneId}/messages`,{method:"POST",headers:{Authorization:`Bearer ${waToken}`,"Content-Type":"application/json"},body:JSON.stringify({messaging_product:"whatsapp",recipient_type:"individual",to:conv.wa_id,type:"text",text:{preview_url:false,body:text}})});
  if(!api.ok)return json({error:`Meta API ${api.status}: ${(await api.text()).slice(0,600)}`},502);
  const {data:settings}=await service.from("whatsapp_service_settings").select("id").eq("id",1).maybeSingle();
  const {error:insertErr}=await service.from("whatsapp_messages").insert({conversation_id:conversationId,direction:"outbound",message_type:"text",message_text:text,response_mode:"manual"});if(insertErr)return json({error:insertErr.message},500);
  await service.from("whatsapp_conversations").update({status:"handled",last_message_at:new Date().toISOString()}).eq("id",conversationId);
  return json({ok:true});
});
