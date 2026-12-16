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
      if (planning) {
        const text = params.input[0].text;
        if (
          ![
            "分析产物",
            "终止子代理",
            "写入被拒",
            "思考强度",
            "不修改文件",
          ].every((x) => text.includes(x))
        )
          process.exit(3);
        send({
          method: "item/agentMessage/delta",
          params: {
            threadId,
            turnId,
            itemId: "plan",
            delta: "分析产物可复用；终止子代理；写入被拒提示；默认思考强度设置",
          },
        });
        send({
          method: "turn/completed",
          params: {
            threadId,
            turn: { id: turnId, status: "completed", error: null },
          },
        });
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
