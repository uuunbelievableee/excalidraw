const fs=require('fs'),path=require('path'),http=require('http'),crypto=require('crypto'),cp=require('child_process');
const root='/Users/unbelievable/projects/AI-Builder/excalidraw',dir=__dirname;
const {chromium}=require(require.resolve('playwright',{paths:[root]}));
const {WebSocket}=require(require.resolve('ws',{paths:[root]}));
const gatewayPassword=crypto.randomBytes(24).toString('hex'),editorPassword=crypto.randomBytes(24).toString('hex');
const out={realCodeServerVersion:'4.146.0',transport:'loopback HTTP; localhost Secure-cookie exception; does not verify public HTTPS',checks:{},responses:[],websocket:{sent:0,received:0}};
let browser,board,upstream,gateway;const children=[];
const save=()=>fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify(out,null,2),{mode:0o600});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function rejectedWs(origin){return new Promise(resolve=>{let done=false;const w=new WebSocket('ws://localhost:43001/',{origin});const finish=status=>{if(done)return;done=true;clearTimeout(t);w.terminate();resolve(status)};const t=setTimeout(()=>finish(null),4000);w.on('unexpected-response',(_,r)=>{const status=r.statusCode;r.destroy();finish(status)});w.on('open',()=>finish(101));w.on('error',()=>finish(null))})}
async function ready(url){for(let i=0;i<80;i++){try{await fetch(url);return}catch{}await pause(250)}throw Error('service_not_ready')}
(async()=>{try{
 fs.mkdirSync(path.join(dir,'home'),{recursive:true,mode:0o700});
 const binary=path.join(dir,'code-server-4.146.0-macos-arm64/bin/code-server');
 upstream=cp.spawn(binary,['--bind-addr','127.0.0.1:43002','--auth','password','--disable-telemetry','--disable-update-check',path.join(dir,'home')],{env:{PATH:process.env.PATH,HOME:path.join(dir,'home'),LANG:'en_US.UTF-8',TMPDIR:dir,XDG_CONFIG_HOME:path.join(dir,'home/config'),PASSWORD:editorPassword},stdio:'ignore',detached:true});children.push(upstream);await ready('http://127.0.0.1:43002/login');
 let proxy=fs.readFileSync(path.join(root,'scripts/local-vscode-gateway.mjs'),'utf8').replace('const GATEWAY_PORT = 3001;','const GATEWAY_PORT = 43001;').replace('const CODE_SERVER_PORT = 8080;','const CODE_SERVER_PORT = 43002;').replace('const APP_PORT = 3000;','const APP_PORT = 43000;');
 proxy=proxy.replace('SameSite=Strict; Max-Age=','SameSite=None; Secure; Partitioned; Max-Age=');
 proxy=proxy.replace('upstreamResponse.headers,',`{ ...upstreamResponse.headers, ...(upstreamResponse.headers['set-cookie'] ? {'set-cookie':upstreamResponse.headers['set-cookie'].map(v=>{if(!/^code-server-session=/.test(v))return v;return v.replace(/;\\s*SameSite=[^;]*/ig,'').replace(/;\\s*Secure(?=;|$)/ig,'').replace(/;\\s*Partitioned(?=;|$)/ig,'')+'; Secure; SameSite=None; Partitioned'})} : {}) },`);
 fs.writeFileSync(path.join(dir,'gateway.mjs'),proxy);
 gateway=cp.spawn(process.execPath,[path.join(dir,'gateway.mjs')],{env:{PATH:process.env.PATH,HOME:path.join(dir,'home'),LOCAL_VSCODE_GATEWAY_PASSWORD:gatewayPassword},stdio:'ignore',detached:true});children.push(gateway);await ready('http://localhost:43001/');
 out.checks.anonymousWsStatus=await rejectedWs('http://localhost:43001');out.checks.wrongOriginWsStatus=await rejectedWs('http://untrusted.invalid');
 const anonymous=await fetch('http://localhost:43001/',{redirect:'manual'});out.checks.anonymousHttpStatus=anonymous.status;if(anonymous.status!==401)throw Error('anonymous_not_denied');
 out.checks.wrongOriginHttpStatus=(await fetch('http://localhost:43001/_local-gateway-login',{method:'POST',headers:{Origin:'http://untrusted.invalid','Content-Type':'application/x-www-form-urlencoded'},body:'passphrase=wrong&challenge=wrong',redirect:'manual'})).status;
 board=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end('<iframe title="real-editor" src="http://localhost:43001/" sandbox="allow-scripts allow-forms allow-same-origin" style="width:100vw;height:100vh"></iframe>')});await new Promise(r=>board.listen(43000,'127.0.0.1',r));
 browser=await chromium.launch({channel:'chrome',headless:true,args:['--no-proxy-server']});const ctx=await browser.newContext(),page=await ctx.newPage();
 page.on('response',r=>{try{const u=new URL(r.url());if(u.port==='43001'&&['/','/login'].includes(u.pathname))out.responses.push({path:u.pathname,method:r.request().method(),status:r.status()})}catch{}});
 page.on('websocket',ws=>{ws.on('framesent',()=>out.websocket.sent++);ws.on('framereceived',()=>out.websocket.received++)});
 const cdp=await ctx.newCDPSession(page);await cdp.send('Network.enable');out.websocket.handshakeStatuses=[];cdp.on('Network.webSocketHandshakeResponseReceived',e=>out.websocket.handshakeStatuses.push(e.response.status));
 await page.goto('http://127.0.0.1:43000');let frame=page.frameLocator('iframe');await frame.locator('input[name="passphrase"]').fill(gatewayPassword);await frame.locator('[type="submit"]').click();
 await frame.locator('input[name="password"]').waitFor({timeout:15000});out.checks.realLoginPage=true;
 await frame.locator('input[name="password"]').fill('deliberately-incorrect-fixture');await frame.locator('[type="submit"]').click();await frame.locator('input[name="password"]').waitFor();await frame.getByText(/Incorrect password/i).waitFor({timeout:15000});out.checks.wrongPasswordRemainsOnLogin=true;
 await frame.locator('input[name="password"]').fill(editorPassword);await frame.locator('[type="submit"]').click();
 await frame.locator('.monaco-workbench').waitFor({timeout:90000});out.checks.realWorkbenchLoaded=true;
 await pause(4000);const cookies=await ctx.cookies();out.cookies=cookies.filter(c=>['code-server-session','excalidraw_local_vscode_gate'].includes(c.name)).map(c=>({name:c.name,secure:c.secure,httpOnly:c.httpOnly,sameSite:c.sameSite,partitioned:!!c.partitionKey}));
 out.checks.partitionedEditorCookie=out.cookies.some(c=>c.name==='code-server-session'&&c.secure&&c.httpOnly&&c.sameSite==='None'&&c.partitioned);
 out.checks.realWebSocketBidirectional=out.websocket.sent>0&&out.websocket.received>0&&out.websocket.handshakeStatuses.includes(101);
 const otherPage=await ctx.newPage();const otherResponse=await otherPage.goto('http://localhost:43001/');out.checks.otherPartitionDenied=otherResponse.status()===401;await otherPage.close();
 out.passed=out.checks.anonymousWsStatus===401&&out.checks.wrongOriginWsStatus===403&&out.checks.otherPartitionDenied&&out.checks.realWorkbenchLoaded&&out.checks.partitionedEditorCookie&&out.checks.realWebSocketBidirectional&&out.checks.wrongOriginHttpStatus===403;
 }catch(e){out.passed=false;out.failureType=e.name;out.failureCode=/^[a-z_]{1,64}$/.test(e.message)?e.message:'bounded_real_browser_validation_failed'}finally{save();if(browser)await browser.close().catch(()=>{});if(board)board.closeAllConnections?.();if(board)board.close();for(const c of children){if(c.pid)try{process.kill(-c.pid,'SIGTERM')}catch{}}console.log(JSON.stringify({passed:out.passed,checks:out.checks,failureCode:out.failureCode,report:path.join(dir,'result.json')}))}})();
