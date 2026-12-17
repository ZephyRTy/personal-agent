// Render production components with synthetic data, in a hidden isolated Electron window.
import { _electron } from "playwright-core";
import { build } from "esbuild";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../../", import.meta.url));
const temp = mkdtempSync(join(tmpdir(),"boot-panels-"));
const out = join(root,".acceptance","boot-panels");
mkdirSync(out,{recursive:true});
let app;
try {
  await build({
    stdin:{resolveDir:join(root,"apps/desktop/src"),loader:"tsx",contents:`
      import { createRoot } from "react-dom/client";
      import "./styles/tokens.css";
      import "./styles/workbench.css";
      import { ShadowAdviceCard } from "./components/ShadowAdviceCard.tsx";
      import { ReviewResults } from "./components/ReviewResults.tsx";
      import { TokenBreakdown } from "./components/TokenBreakdown.tsx";
      const root = createRoot(document.getElementById("root"));
      const rows = [0,null,2200,4600,3000,2000,3500,1100,500].map(n =>
        ({role:"执行",usage:n===null ? null : {totalTokens:n}}));
      rows.push({role:"监督",usage:{totalTokens:600}});
      const review = {
        checklist:{items:[
          {source:"原始要求",assertion:"支持导入和导出",manual:false},
          {source:"设计约束",assertion:"文字对比度与页面层次清晰",manual:true},
          {source:"补充要求",assertion:"提供键盘导航",manual:false}]},
        review:{findings:[
          {item:2,result:"有依据",reason:"需核对实际截图"},
          {item:1,result:"不符合",reason:"已验证导入，导出入口仍然缺失。"}],
          suggestions:["补测导出文件能否重新导入。"]}};
      window.showCases = (edge=false)=>root.render(<main style={{display:"grid",gap:16,padding:16,gridTemplateColumns:edge?"minmax(0, 620px) 320px":"minmax(0,1fr) 298px"}}>
        <div style={{minWidth:0}}>
          <ShadowAdviceCard summary={edge?"x".repeat(250):"定向提醒 · 实施计划只包含导入，未包含要求的导出功能。"}
            impact={edge?undefined:"用户可能无法导出项目配置。"} triggers={edge?[]:["计划冲突"]} sources={edge?[]:[12,18]} durationMs={0}/>
          <div style={{height:16}}/>
          <ReviewResults {...review} requirementVersion={2}/>
        </div>
        <aside style={{minWidth:0}}><TokenBreakdown rows={edge?rows.slice(0,2):rows}/></aside>
      </main>);
      window.showCases();
    `},bundle:true,jsx:"automatic",outfile:join(temp,"ui.js"),define:{"process.env.NODE_ENV":'"production"'}
  });
  writeFileSync(join(temp,"index.html"),'<meta charset="utf-8"><link rel="stylesheet" href="ui.css"><div id="root"></div><script src="ui.js"></script>');
  writeFileSync(join(temp,"main.cjs"),`
    const { app, BrowserWindow } = require("electron");
    app.setPath("userData",__dirname);
    app.whenReady().then(()=>{global.win=new BrowserWindow({show:false,width:940,height:880});
      global.win.loadFile(__dirname+"/index.html");});
  `);
  app=await _electron.launch({args:[join(temp,"main.cjs")],cwd:root});
  const page=await app.firstWindow();
  page.setDefaultTimeout(7000);
  const card=page.locator(".shadow-advice");
  await card.locator("summary").focus();
  await page.keyboard.press("Enter");
  await card.getByText("#12、#18").waitFor();
  assert.equal(await card.locator("button").count(),0);
  assert.match(await card.innerText(),/0ms/);
  const items=page.locator(".review-results details");
  assert.deepEqual(await items.locator(".rr-tag").allTextContents(),["不符合","人工判断","缺证据"]);
  await items.first().locator("summary").focus();
  await page.keyboard.press("Space");
  await items.first().getByText(/导出入口仍然缺失/).waitFor();
  const trend=page.locator(".tb-column");
  assert.equal(await trend.count(),8);
  assert.match(await trend.first().getAttribute("aria-label"),/第 2 轮.*1,100/);
  assert.match(await trend.last().getAttribute("aria-label"),/第 9 轮.*0 Token/);
  await page.screenshot({path:join(out,"panels.png")});
  await page.evaluate(()=>{document.documentElement.dataset.theme="dark"; window.showCases(true);});
  await card.getByText("暂无证据").waitFor();
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1080,900));
  await page.waitForFunction(()=>innerWidth===1080);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),1080);
  assert.doesNotMatch(await page.locator(".token-breakdown").innerText(),/NaN|%/);
  assert.match(await trend.first().getAttribute("aria-label"),/缺报/);
  await page.screenshot({path:join(out,"compact-panel-dark.png"),fullPage:true});
  console.log("PASS BOOT-01/02/03",out);
} finally {
  await app?.close();
  rmSync(temp,{recursive:true,force:true});
}
