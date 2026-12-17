#!/usr/bin/env node
// Isolated ACP brain. No filesystem or network tools.
if (process.argv.includes("models")) {
  for (const level of ["Low", "Medium", "High"]) {
    console.log(`gemini-4-neon-${level.toLowerCase()}\tGemini 4 Neon (${level})`);
  }
  process.exit(0);
}
if (!process.argv.includes("acp")) process.exit(1);
const send = message => console.log(JSON.stringify({jsonrpc:"2.0", ...message}));
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {method,id,params} = JSON.parse(line);
  if (method === "initialize") return send({id,result:{agentCapabilities:{promptCapabilities:{image:true}}}});
  if (method === "session/new") return send({id,result:{sessionId:"fixture"}});
  if (method !== "session/prompt") return send({id,result:{}});
  const text = params.prompt[0].text;
  if (/"userMessage"\s*:\s*"等待中止/.test(text)) return;
  if (params.prompt.some(p=>p.type==="image")) {
    if (!params.prompt.some(p=>p.mimeType==="image/png" && p.data.startsWith("iVBOR"))) process.exit(8);
    send({method:"session/update",params:{sessionId:"fixture",update:{
      sessionUpdate:"agent_message_chunk",content:{text:text.includes("由宿主写入") ? JSON.stringify({summary:"VISION_OK",files:[]}) : "[FINAL]\nVISION_OK"}
    }}});
    return send({id,result:{stopReason:"end_turn"}});
  }
  const review = text.includes("只读交付审阅者");
  const reply = review
    ? {complete:true, answer:JSON.parse(text.split("\n\n---\n").at(-1)).answer}
    : {intent:"direct_reply",reply:"已在主对话回答"};
  send({method:"session/update",params:{sessionId:"fixture",update:{
    sessionUpdate:"agent_message_chunk",content:{text:JSON.stringify(reply)}
  }}});
  send({id,result:{stopReason:"end_turn"}});
});
