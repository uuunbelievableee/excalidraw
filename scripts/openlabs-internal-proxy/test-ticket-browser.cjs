// Isolated offline regression against the already installed real code-server.
// The HTTPS relay uses a fixture-only exact SPKI pin in a fresh Chrome context.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright');
const { WebSocket } = require('ws');

const binary = process.argv[2];
assert.ok(binary && fs.existsSync(binary), 'provide an existing code-server executable');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l1-ticket-browser-'));
const parent = 'https://board.test';
const origin = 'https://editor.test';
const binding = 'a'.repeat(43);
const sandboxCreatedAt = '2026-12-14T18:35:59.828644+00:00';
const runId = 'a'.repeat(32);
const stopAtMs = Date.now() + 240000;
const config = { origin, parentOrigins: [parent], password: crypto.randomBytes(32).toString('hex'), runId, stopAtMs, expiresAtMs: stopAtMs, entryMode: 'ticket' };
const password = crypto.randomBytes(32).toString('hex');
const configFile = path.join(root, 'config.json');
let upstream, gateway, relay, browser, latestTicket, output = '';
const checks = {};
let phase = "setup";
const fixtureCookie = crypto.randomBytes(32).toString('hex');
function mint(overrides = {}) {
  const ticket = crypto.randomBytes(32).toString('hex');
  const digest = crypto.createHash('sha256').update(ticket).digest('hex');
  fs.writeFileSync(path.join(root, `ticket-${digest}.json`), JSON.stringify({ runId, sandboxCreatedAt, origin, parentOrigin:parent, binding, expiresAtMs:Date.now()+25000,sessionExpiresAtMs:stopAtMs,...overrides }), { mode:0o600,flag:'wx' });
  return ticket;
}
const get = (url='/', headers={}) => new Promise((resolve,reject) => {
  const req=http.request({host:'127.0.0.1',port:8092,path:url,headers:{Host:'localhost:8092','Sec-Fetch-Dest':'iframe','Sec-Fetch-Mode':'navigate',...headers}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);req.end();
});
const wsStatus = (sourceOrigin,cookie) => new Promise(resolve=>{
  const ws=new WebSocket('ws://127.0.0.1:8092/',{headers:{Host:'localhost:8092',Origin:sourceOrigin,...(cookie?{Cookie:cookie}:{})},handshakeTimeout:4000});
  const finish=status=>{ws.terminate();resolve(status)};
  ws.once('unexpected-response',(_,res)=>{res.resume();finish(res.statusCode)});ws.once('open',()=>finish(101));ws.once('error',()=>resolve(null));
});
async function ready(port) { for(let i=0;i<100;i++){try{await fetch(`http://127.0.0.1:${port}/login`);return;}catch{await new Promise(r=>setTimeout(r,100));}}throw Error('local_ready_timeout'); }
function responseHeaders(req){return {...req.headers,host:'localhost:8092'};}
function forward(req,res) {
  const proxy=http.request({hostname:'127.0.0.1',port:8092,path:req.url,method:req.method,headers:responseHeaders(req)},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});proxy.on('error',()=>{res.writeHead(502);res.end();});req.pipe(proxy);
}
(async()=>{
  const editorHome=path.join(root,'home');
  const editorConfig=path.join(editorHome,'.config/code-server/config.yaml');
  const editorManifest=path.join(editorHome,'.local/state/ai-builder-init/authentication.json');
  fs.mkdirSync(path.dirname(editorConfig),{recursive:true,mode:0o700});fs.mkdirSync(path.dirname(editorManifest),{recursive:true,mode:0o700});
  const editorText=`bind-addr: 0.0.0.0:8080\nauth: password\npassword: ${JSON.stringify(password)}\ncert: false\n`;
  fs.writeFileSync(editorConfig,editorText,{mode:0o600});fs.writeFileSync(editorManifest,JSON.stringify({configSHA256:crypto.createHash('sha256').update(editorText).digest('hex')}),{mode:0o600});
  fs.writeFileSync(configFile,JSON.stringify(config),{mode:0o600});
  upstream=spawn(binary,['--config',editorConfig,'--bind-addr','127.0.0.1:8080','--auth','password','--disable-telemetry','--disable-update-check','--disable-workspace-trust',editorHome],{env:{PATH:process.env.PATH,HOME:editorHome,TMPDIR:root,LANG:'en_US.UTF-8'},stdio:'ignore'});
  await ready(8080);
  assert.equal((await fetch('http://127.0.0.1:8080/',{redirect:'manual'})).status,302,'direct code-server still requires password');
  gateway=spawn(process.execPath,[path.join(__dirname,'service.mjs'),configFile],{env:{PATH:process.env.PATH,HOME:editorHome},stdio:['ignore','pipe','pipe']});gateway.stdout.on('data',c=>output+=c);gateway.stderr.on('data',c=>output+=c);await ready(8092);
  checks.anonHttp=(await get())===401;checks.anonWs=(await wsStatus(origin))===401;checks.wrongOriginWs=(await wsStatus('https://wrong.test'))===403;checks.wrongHost=(await get('/',{Host:'wrong.test'}))===403;
  checks.invalidTicket=(await get('/?_l1_entry='+'0'.repeat(64)))===401;
  checks.expiredTicket=(await get('/?_l1_entry='+mint({expiresAtMs:Date.now()-1})))===401;
  checks.wrongRun=(await get('/?_l1_entry='+mint({runId:'b'.repeat(32)})))===401;
  checks.wrongSandbox=(await get('/?_l1_entry='+mint({sandboxCreatedAt:'wrong'})))===401;
  checks.wrongParent=(await get('/?_l1_entry='+mint({parentOrigin:'https://wrong.test'})))===401;
  checks.wrongOriginTicket=(await get('/?_l1_entry='+mint(),{Origin:'https://wrong.test'}))===401;
  checks.topLevelTicket=(await get('/?_l1_entry='+mint(),{'Sec-Fetch-Dest':'document'}))===401;
  const replay=mint();const statuses=await Promise.all([get('/?_l1_entry='+replay),get('/?_l1_entry='+replay)]);checks.atomicConsume=statuses.sort().join(',')==='303,401';
  phase="tls_fixture";
  const cert=path.join(root,'cert.pem'),key=path.join(root,'key.pem');
  const openssl=spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=board.test','-addext','subjectAltName=DNS:board.test,DNS:editor.test'],{stdio:'ignore'});assert.equal(openssl.status,0,'TLS fixture certificate');
  const certificate=fs.readFileSync(cert);const pin=crypto.createHash('sha256').update(new crypto.X509Certificate(certificate).publicKey.export({type:'spki',format:'der'})).digest('base64');
  relay=https.createServer({key:fs.readFileSync(key),cert:certificate},(req,res)=>{
    if(req.headers.host==='editor.test')return forward(req,res);
    if(req.headers.host!=='board.test'){res.writeHead(403);res.end();return;}
    res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');
    if(req.url==='/authorize'){res.writeHead(303,{'Set-Cookie':`fixture-auth=${fixtureCookie}; Path=/; HttpOnly; Secure; SameSite=Strict`,Location:'/'});res.end();return;}
    if(req.url==='/api/vscode/session?launch=fixture'){
      if(!String(req.headers.cookie).includes(`fixture-auth=${fixtureCookie}`)){res.writeHead(401);res.end();return;}
      if(req.headers['sec-fetch-site']!=='same-origin'||req.headers['sec-fetch-dest']!=='iframe'){res.writeHead(403);res.end();return;}
      latestTicket=mint();res.writeHead(303,{Location:`${origin}/?_l1_entry=${latestTicket}`});res.end();return;
    }
    res.setHeader('Content-Type','text/html');res.end('<iframe title="editor" src="/api/vscode/session?launch=fixture" referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-forms" style="width:100vw;height:90vh"></iframe>');
  });
  relay.on('upgrade',(req,socket,head)=>{
    if(req.headers.host!=='editor.test'){socket.destroy();return;}
    const proxy=http.request({host:'127.0.0.1',port:8092,path:req.url,method:req.method,headers:responseHeaders(req)});
    proxy.on('upgrade',(res,up,upHead)=>{let raw=`HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\n`;for(let i=0;i<res.rawHeaders.length;i+=2)raw+=`${res.rawHeaders[i]}: ${res.rawHeaders[i+1]}\r\n`;socket.write(raw+'\r\n');if(upHead.length)socket.write(upHead);if(head.length)up.write(head);socket.pipe(up).pipe(socket);socket.on('error',()=>up.destroy());up.on('error',()=>socket.destroy());});proxy.on('response',()=>socket.destroy());proxy.on('error',()=>socket.destroy());proxy.end();
  });
  phase="tls_listen";
  relay.listen(44300,'127.0.0.1');await once(relay,'listening');
  phase="browser_launch";
  browser=await chromium.launch({channel:'chrome',headless:true,args:['--no-proxy-server','--host-resolver-rules=MAP board.test 127.0.0.1:44300,MAP editor.test 127.0.0.1:44300',`--ignore-certificate-errors-spki-list=${pin}`]});
  const ctx=await browser.newContext(),page=await ctx.newPage();
  let upgrade101=0,sent=0,received=0;const cdp=await ctx.newCDPSession(page);await cdp.send('Network.enable');cdp.on('Network.webSocketHandshakeResponseReceived',e=>{if(e.response.status===101)upgrade101++;});page.on('websocket',w=>{w.on('framesent',()=>sent++);w.on('framereceived',()=>received++);});
  phase="browser_authorize_and_load";
  await page.goto(parent+'/authorize');const frame=page.frameLocator('iframe');await frame.locator('.monaco-workbench').waitFor({timeout:45000});
  checks.autoEditor=true;
  const cookies=(await ctx.cookies()).filter(c=>['excalidraw_local_vscode_gate','code-server-session'].includes(c.name));checks.privatePartitionedCookies=cookies.length===2&&cookies.every(c=>c.secure&&c.httpOnly&&c.sameSite==='None'&&!!c.partitionKey);
  checks.noTicketInParentDom=await page.locator('iframe').getAttribute('src')==='/api/vscode/session?launch=fixture';
  checks.ticketReplay=(await get('/?_l1_entry='+latestTicket))===401;
  await page.waitForFunction(()=>!!document.querySelector('iframe'));for(let i=0;i<50&&(!sent||!received);i++)await new Promise(r=>setTimeout(r,100));
  checks.ws101AndFrames=(upgrade101>0||output.includes('"httpStatus":101'))&&sent>0&&received>0;
  const wsEvidence={browser101:upgrade101,gateway101:output.includes('"httpStatus":101'),browserSent:sent,browserReceived:received};
  phase="refresh";
  const firstTicket=latestTicket;await page.reload();await frame.locator('.monaco-workbench').waitFor({timeout:45000});checks.refreshReconnect=latestTicket!==firstTicket;
  const other=await browser.newContext();const otherPage=await other.newPage();const denied=otherPage.waitForResponse(r=>new URL(r.url()).pathname==='/api/vscode/session'&&r.status()===401);await otherPage.goto(parent);await denied;checks.unauthorizedBoard=true;await other.close();
  checks.browserScriptCannotRedeem=(await page.evaluate(async()=>{const r=await fetch('/api/vscode/session?launch=fixture');return r.status;}))===403;
  checks.noSecretsInLogs=!output.includes(password)&&!output.includes(config.password)&&!output.includes(latestTicket);
  console.log(JSON.stringify({wsEvidence}));
  assert.ok(Object.values(checks).every(Boolean),`failed checks ${Object.entries(checks).filter(([,v])=>!v).map(([k])=>k).join(',')}`);
  console.log(JSON.stringify({passed:true,checks,realCodeServer:true,fixtureTlsPin:true}));
})().catch(error=>{console.error(JSON.stringify({passed:false,phase,checks,errorCode:error.code,errorType:error.name,reason:/^[A-Za-z0-9_ ,:-]{1,150}$/.test(error.message)?error.message:'bounded_ticket_test_failed'}));process.exitCode=1;}).finally(async()=>{if(browser)await browser.close().catch(()=>{});if(relay){relay.closeAllConnections?.();relay.close();}if(gateway)gateway.kill();if(upstream)upstream.kill();fs.rmSync(root,{recursive:true,force:true});});
