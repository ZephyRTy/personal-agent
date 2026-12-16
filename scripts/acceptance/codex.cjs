#!/usr/bin/env node
// Deterministic app-server fixture. Only writes its single test file after consent.
const fs = require("node:fs");
const path = require("node:path");
const root = fs.realpathSync(process.env.HARNESS_DATA_DIR);
const planning = process.cwd() === path.join(path.dirname(root), "Acceptance");
if (
  process.argv[2] !== "app-server" ||
  (!planning &&
    !process.cwd().startsWith(path.join(root, "worktrees") + path.sep)) ||
  fs.readFileSync("guard.txt", "utf8") !== "keep\n"
)
  process.exit(2);
const send = (payload) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
const threadId = "fixture-thread";
const turnId = "fixture-turn";
require("node:readline")
  .createInterface({ input: process.stdin })
  .on("line", (line) => {
    const { id, method, result, params } = JSON.parse(line);
    if (method === "initialize")
      send({ id, result: { userAgent: "acceptance-fixture" } });
    if (method === "thread/start")
      send({ id, result: { thread: { id: threadId } } });
    if (method === "turn/start") {
      send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
      if (planning || params.input[0].text.includes("先出一份规划方案")) {
        const text = params.input[0].text;
        if (text.includes("DIRECTCHECK") && text.includes("由宿主写入")) {
          const delta = JSON.stringify({summary:"完成预览",files:[{path:"guard.txt",content:"preview\n"}]});
          send({method:"item/agentMessage/delta",params:{threadId,turnId,itemId:"direct",delta}});
          send({method:"turn/completed",params:{threadId,turn:{id:turnId,status:"completed"}}});
          return;
        }
        if (
          ![
            "分析产物",
            "终止子代理",
            "写入被拒",
            "思考强度",
            "逐项给出建议",
          ].every((x) => text.includes(x))
        )
          process.exit(3);
        for (const text of ["核对记录", "整理结果"]) {
          send({ method: "item/agentMessage/delta", params: { threadId, turnId, delta: text } });
          send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", phase: "commentary", text } } });
        }
        send({
          method: "item/agentMessage/delta",
          params: {
            threadId,
            turnId,
            itemId: "plan",
            delta: "分析产物可复用；终止子代理；写入被拒提示；默认思考强度设置",
          },
        });
        send({ method: "item/completed", params: { threadId, turnId,
          item: { type: "agentMessage", phase: "final_answer", text: "分析产物可复用；终止子代理；写入被拒提示；默认思考强度设置" },
        } });
        send({
          method: "turn/completed",
          params: {
            threadId,
            turn: { id: turnId, status: "completed", error: null },
          },
        });
        return;
      }
      if (params.input[0].text.includes("出一个分析文档")) {
        const prompt = params.input[0].text;
        if (!prompt.includes("分析产物可复用") || prompt.includes("核对记录")) process.exit(4);
        fs.writeFileSync("analysis.md", "# 分析\n分析产物可复用\n", { flag: "wx" });
        send({ method: "item/agentMessage/delta", params: { threadId, turnId, delta: "已生成 analysis.md" } });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
        return;
      }
      send({
        id: 9001,
        method: "item/fileChange/requestApproval",
        params: {
          threadId,
          turnId,
          itemId: "file",
          reason: "Create alpha.txt in acceptance repository",
        },
      });
    }
    if (id === 9001 && result) {
      if (result.decision === "accept")
        fs.writeFileSync("alpha.txt", "ALPHA\n", { flag: "wx" });
      send({
        method: "item/agentMessage/delta",
        params: {
          threadId,
          turnId,
          itemId: "report",
          delta: "Fixture " + result.decision,
        },
      });
      send({
        method: "turn/completed",
        params: {
          threadId,
          turn: { id: turnId, status: "completed", error: null },
        },
      });
    }
  });
