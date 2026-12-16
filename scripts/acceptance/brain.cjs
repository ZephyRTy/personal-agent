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
  if (method === "session/new") return send({id,result:{sessionId:"fixture"}});
  if (method !== "session/prompt") return send({id,result:{}});
  const text = params.prompt[0].text;
  if (text.includes('"userMessage": "等待中止')) return;
  const review = text.includes("只读交付审阅者");
  const reply = review
    ? {complete:true, answer:JSON.parse(text.split("\n\n---\n").at(-1)).answer}
    : {intent:"direct_reply",reply:"已在主对话回答"};
  send({method:"session/update",params:{sessionId:"fixture",update:{
    sessionUpdate:"agent_message_chunk",content:{text:JSON.stringify(reply)}
  }}});
  send({id,result:{stopReason:"end_turn"}});
});
