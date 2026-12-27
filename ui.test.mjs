// CI専用。実サービスや認証済みブラウザに触れない、自己完結のローカル実画面試験。
import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {createHmac} from "node:crypto";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawn,spawnSync} from "node:child_process";
import {once} from "node:events";
const src=new URL(".",import.meta.url),delay=ms=>new Promise(r=>setTimeout(r,ms));
const allowed={"/":"index.html","/index.html":"index.html","/style.css":"style.css","/app.mjs":"app.mjs","/core.mjs":"core.mjs","/favicon.svg":"favicon.svg"};
const mime={"index.html":"text/html;charset=utf-8","style.css":"text/css;charset=utf-8","app.mjs":"text/javascript;charset=utf-8","core.mjs":"text/javascript;charset=utf-8","favicon.svg":"image/svg+xml"};
async function until(fn,limit=6000){const stop=Date.now()+limit;while(Date.now()<stop){try{const r=await fn();if(r)return r;}catch{}await delay(70);}throw new Error("ブラウザ試験が時間内に完了しませんでした");}
test("実Chromium: PC・390・320px、計算・明細・印刷", {timeout:90000},async()=>{
 const chrome=process.env.CHROME_BIN||["google-chrome","google-chrome-stable","chromium"].find(x=>spawnSync(x,["--version"],{stdio:"ignore"}).status===0);
 assert.ok(chrome,"Chrome/Chromiumが必要です（CIには事前導入済み）");
 const temp=await mkdtemp(join(tmpdir(),"tool-ui-"));let proc,ws,server;const requests=[],errors=[],blocked=[];
 try{
  server=createServer(async(req,res)=>{try{const name=allowed[new URL(req.url,"http://localhost").pathname];if(!name){res.writeHead(404).end();return;}const b=await readFile(new URL(name,src));res.writeHead(200,{"Content-Type":mime[name],"Cache-Control":"no-store"}).end(b);}catch{res.writeHead(500).end();}});
  server.listen(0,"127.0.0.1");await once(server,"listening");const origin="http://127.0.0.1:"+server.address().port;
  proc=spawn(chrome,["--headless=new","--remote-debugging-port=0","--remote-debugging-address=127.0.0.1","--user-data-dir="+join(temp,"profile"),"--disable-extensions","--disable-background-networking","--disable-component-update","--no-first-run","--no-default-browser-check","--disable-gpu","about:blank"],{stdio:["ignore","ignore","ignore"]});
  const port=await until(async()=>{const x=await readFile(join(temp,"profile","DevToolsActivePort"),"utf8");return Number(x.split("\n")[0]);},15000);
  const page=await until(async()=>{const list=await(await fetch("http://127.0.0.1:"+port+"/json/list")).json();return list.find(x=>x.type==="page");});
  ws=new WebSocket(page.webSocketDebuggerUrl);
  await Promise.race([once(ws,"open"),delay(5000).then(()=>{throw new Error("CDP接続失敗");})]);
  let id=0;const calls=new Map();
  ws.addEventListener("message",e=>{const m=JSON.parse(e.data);
    if(m.id&&calls.has(m.id)){const {resolve,reject,timer}=calls.get(m.id);clearTimeout(timer);calls.delete(m.id);m.error?reject(new Error("ブラウザコマンド失敗："+m.error.message)):resolve(m.result);}
    if(m.method==="Network.requestWillBeSent")requests.push(m.params.request.url);
    if(m.method==="Runtime.exceptionThrown")errors.push(m.params.exceptionDetails.text||"JS例外");
  });
  const cdp=(method,params={})=>new Promise((resolve,reject)=>{const n=++id,timer=setTimeout(()=>{calls.delete(n);reject(new Error("CDP応答なし："+method));},8000);calls.set(n,{resolve,reject,timer});ws.send(JSON.stringify({id:n,method,params}));});
  const run=async expression=>{const r=await cdp("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error("画面試験スクリプト例外");return r.result.value;};
  await cdp("Page.enable");await cdp("Runtime.enable");await cdp("Network.enable");
  // PDFの印刷内部処理（data: 等）とネットワーク送信は別。HTTP(S)はテストのローカル起点だけ許可。
  const local=u=>u.startsWith(origin+"/"),web=u=>/^https?:/i.test(u);
  ws.addEventListener("message",e=>{const m=JSON.parse(e.data);if(m.method==="Fetch.requestPaused"){
    const {requestId,request}=m.params,allow=local(request.url);
    if(!allow){const u=new URL(request.url);blocked.push(u.origin);}
    cdp(allow?"Fetch.continueRequest":"Fetch.failRequest",allow?{requestId}:{requestId,errorReason:"BlockedByClient"}).catch(()=>{errors.push("通信制御コマンド失敗");});
  }});
  await cdp("Fetch.enable",{patterns:[{urlPattern:"http://*"},{urlPattern:"https://*"}]});

  // 架空サンプルを読み込む確認ダイアログだけをテスト内で承認。
  let unexpectedDialog=false;
  ws.addEventListener("message",e=>{const m=JSON.parse(e.data);if(m.method==="Page.javascriptDialogOpening"){const ok=m.params.type==="confirm"&&m.params.message==="現在の入力を架空の入力例に置き換えますか？";if(!ok)unexpectedDialog=true;cdp("Page.handleJavaScriptDialog",{accept:ok}).catch(()=>{});}});
  for(const width of [1280,390,320]){
    await cdp("Emulation.setDeviceMetricsOverride",{width,height:900,deviceScaleFactor:1,mobile:width<500});
    await cdp("Page.navigate",{url:origin+"/"});await until(()=>run("document.readyState==='complete' && document.getElementById('grand')?.textContent==='¥0'"));
    assert.equal(await run("innerWidth"),width);assert.ok(await run("document.documentElement.scrollWidth<=innerWidth+1"),"初期状態の横溢れ "+width);
    await run("document.getElementById('sample').click();true");await until(()=>run("document.getElementById('grand').textContent==='¥182,560'"));
    assert.ok(!unexpectedDialog);assert.ok(await run("document.querySelectorAll('#docItems tr').length===3 && !document.getElementById('print').disabled"));
    await run(`(()=>{let f=document.querySelector('#title');f.value='<literal> 架空';f.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
    assert.ok(await run("document.getElementById('docTitle').textContent.includes('<literal>') && !document.querySelector('#docTitle literal')"));
    await run(`(()=>{let f=document.querySelector('[aria-label="1行目 数量"]');f.value='0';f.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
    assert.ok(await run("document.getElementById('print').disabled&&document.getElementById('csv').disabled&&document.getElementById('save').disabled&&document.getElementById('feedback').textContent.length>0"));
    await run(`(()=>{let f=document.querySelector('[aria-label="1行目 数量"]');f.value='1';f.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
    assert.ok(await run("!document.getElementById('print').disabled&&document.getElementById('grand').textContent==='¥182,560'"));
    await run("document.getElementById('add').click();true");assert.equal(await run("document.querySelectorAll('#docItems tr').length"),4);
    await run(`document.querySelector('[aria-label="4行目を削除"]').click();true`);assert.equal(await run("document.querySelectorAll('#docItems tr').length"),3);
    await run(`document.querySelector('a[href="#preview"]').click();true`);await until(()=>run("location.hash==='#preview'"));
    assert.ok(await run("document.documentElement.scrollWidth<=innerWidth+1"),"入力後の横溢れ "+width);
    if(width<500)assert.ok(await run("document.querySelector('.doc-table-scroll').scrollWidth>document.querySelector('.doc-table-scroll').clientWidth"),"狭幅明細は表の中だけ横スクロール");
    if(width===1280){
      await cdp("Emulation.setEmulatedMedia",{media:"print"});
      assert.ok(await run("getComputedStyle(document.querySelector('.head')).display==='none'&&getComputedStyle(document.querySelector('.editor')).display==='none'&&getComputedStyle(document.querySelector('.paper')).display!=='none'"));
      const pdf=await cdp("Page.printToPDF",{preferCSSPageSize:true,printBackground:true});
      const bytes=Buffer.from(pdf.data,"base64");assert.ok(bytes.length>1000&&bytes.subarray(0,4).toString()==="%PDF");
      await cdp("Emulation.setEmulatedMedia",{media:"screen"});
    }
  }
  assert.equal(errors.length,0,"画面のJavaScript例外");
  assert.deepEqual([...new Set(blocked)],[],"外部HTTP(S)への通信試行を遮断しました");
  const internal=u=>u==="about:blank"||u.startsWith("data:")||u.startsWith("blob:"+origin+"/")||u.startsWith("chrome://print/")||u.startsWith("chrome-untrusted://print/");
  const category=u=>local(u)?"local":(web(u)?new URL(u).origin:(/^(?:chrome|chrome-untrusted):/i.test(u)?new URL(u).protocol+"//"+new URL(u).host:new URL(u).protocol));
  console.log("ネットワーク試験（本文なし）:", [...new Set(requests.map(category))].join(", "));
  const unexpected=requests.filter(u=>!local(u)&&!internal(u));
  assert.deepEqual(unexpected.map(category),[],"予期しないリクエスト方式を検出しました");
 }finally{if(ws)ws.close();if(proc&&!proc.killed){proc.kill();await Promise.race([once(proc,"exit").catch(()=>{}),delay(2000)]);}if(server)await new Promise(r=>server.close(r));await rm(temp,{recursive:true,force:true}).catch(()=>{});}
});
