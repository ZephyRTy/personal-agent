// Local test daemon and temporary SQLite only. No subscription traffic.
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHarnessCore} from "../../packages/core/src/index.ts";
import {HarnessApiClient} from "../../apps/desktop/src/lib/client.ts";

function isolated(t) {
  const dataDir=mkdtempSync(join(tmpdir(),"m2-replay-"));
  let core;
  async function stop(){
    if(core){await core.server.stop();core.store.close();core=null;}
  }
  t.after(async()=>{await stop();rmSync(dataDir,{recursive:true,force:true})});
  return async(port=0)=>{
    await stop();
    core=createHarnessCore({dataDir,brain:null,port});
    await core.server.start();
    const {server,store}=core;
    const conn={baseUrl:server.baseUrl,wsUrl:server.wsUrl,authToken:server.authToken,dataDir};
    return {server,store,client:new HarnessApiClient(conn),port:Number(new URL(server.baseUrl).port)};
  };
}
for(const count of [3,501,1100]){
  test("F1 WebSocket replay "+count,{timeout:12000},async t=>{
    const {server,store}=await isolated(t)();
    const offset=store.getLatestSeq();
    for(let i=0;i<count;i++)store.appendEvent({eventType:"upstream_diagnostic",payload:{i}});
    const socket=new WebSocket(server.wsUrl+"?token="+encodeURIComponent(server.authToken)+"&afterSeq="+offset);
    const ids=[];
    try{
      const last=await new Promise((resolve,reject)=>{
        socket.onerror=()=>reject(new Error("test websocket connection failed"));
        socket.onmessage=e=>{
          const msg=JSON.parse(e.data);
          if(msg.type==="event")ids.push(msg.event.seq);
          if(msg.type==="replay_complete") resolve(msg.lastSeq);
        };
      });
      t.diagnostic(JSON.stringify({expected:count,received:ids.length,cursor:last-offset}));
      assert.equal(ids.length,count);
      assert.equal(last,ids.at(-1));
    }finally{socket.close();}
  });
}
test("F2 client recovers after core replacement on same port",async t=>{
  const start=isolated(t);
  const old=await start();
  assert.deepEqual((await old.client.listProjects()).projects,[]);
  const fresh=await start(old.port);
  assert.deepEqual((await fresh.client.listProjects()).projects,[]);
  const status=await old.client.listProjects().then(()=>200,e=>e.status);
  t.diagnostic("new client 200, original client "+status);
  assert.equal(status,200);
});
