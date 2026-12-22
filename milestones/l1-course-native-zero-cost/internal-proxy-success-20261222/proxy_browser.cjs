const fs=require('fs'),http=require('http'),path=require('path');
const root='/Users/unbelievable/projects/AI-Builder/excalidraw';
const {WebSocket}=require(require.resolve('ws',{paths:[root]}));
const {HttpsProxyAgent}=require(require.resolve('https-proxy-agent',{paths:[root]}));
const {originDiagnostic}=require(path.join(root,'scripts/deployment-feasibility/origin-diagnostics.cjs'));
const {chromium}=require(require.resolve('playwright',{paths:[root]}));
const p=JSON.parse(fs.readFileSync(0,'utf8'));
const file='/private/tmp/l1-course-probe-execution/proxy-browser-result.json';
let browser,board,ctx;
const out={phase:'launch',passed:false,responses:[],websocket:{sent:0,received:0},checks:{}};
const save=()=>fs.writeFileSync(file,JSON.stringify(out,null,2),{mode:0o600});
const phase=s=>{out.phase=s;save();process.stdout.write(JSON.stringify({phase:s})+'\n')};
async function rejectedSocket(origin){return new Promise(resolve=>{let done=false;const u=new URL(p.url);u.protocol='wss:';const w=new WebSocket(u,{origin,agent:new HttpsProxyAgent('http://127.0.0.1:7890'),handshakeTimeout:8000});const finish=status=>{if(done)return;done=true;clearTimeout(t);w.terminate();resolve(status)};const t=setTimeout(()=>finish(null),10000);w.on('unexpected-response',(_,r)=>{const status=r.statusCode;r.destroy();finish(status)});w.on('open',()=>finish(101));w.on('error',()=>finish(null))})}

(async()=>{try{
 browser=await chromium.launch({channel:'chrome',headless:true,proxy:{server:'http://127.0.0.1:7890',bypass:'<-loopback>,127.0.0.1,localhost'}});
 ctx=await browser.newContext();
 phase('anonymous_https_request');
 const anon=await ctx.request.get(p.url,{maxRedirects:0,timeout:20000});out.checks.anonymousHttpStatus=anon.status();save();
 if(anon.status()!==401)throw Error('anonymous_https_not_gateway_401');
 phase('unauthorized_websocket_rejection');out.checks.anonymousWsStatus=await rejectedSocket(p.origin);if(out.checks.anonymousWsStatus!==401)throw Error('anonymous_websocket_not_rejected');out.checks.wrongOriginWsStatus=await rejectedSocket('https://untrusted.invalid');if(out.checks.wrongOriginWsStatus!==403)throw Error('wrong_origin_websocket_not_rejected');
 board=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.setHeader('Referrer-Policy','no-referrer');res.end('<iframe title="experimental-editor" referrerpolicy="no-referrer" sandbox="allow-scripts allow-forms allow-same-origin" style="width:100vw;height:100vh" src='+JSON.stringify(p.url)+'></iframe>')});await new Promise(r=>board.listen(43000,'127.0.0.1',r));
 const page=await ctx.newPage();page.setDefaultTimeout(20000);
 let iframeDocumentOrigin,iframeSecurityOrigin;out.clientLoginOrigins=[];
 page.on('request',async request=>{try{if(request.method()!=='POST'||new URL(request.url()).pathname!=='/_local-gateway-login')return;const headers=await request.allHeaders();out.clientLoginOrigins.push({origin:originDiagnostic(headers.origin,p.origin,['http://127.0.0.1:43000'],iframeDocumentOrigin),iframeSecurityOrigin:originDiagnostic(iframeSecurityOrigin,p.origin,['http://127.0.0.1:43000'],iframeDocumentOrigin)})}catch{}});
 const originClass=url=>{try{const u=new URL(url);return u.origin==='http://127.0.0.1:43000'?'local_parent':u.origin===p.origin?'official_preview':'other'}catch{return 'invalid'}};
 out.documents=[];
 page.on('response',async r=>{if(r.request().resourceType()!=='document')return;try{const previous=r.request().redirectedFrom();const prior=previous?await previous.response():null;const location=r.headers().location;out.documents.push({originClass:originClass(r.url()),status:r.status(),mime:r.headers()['content-type']?.split(';')[0]==='text/html'?'text/html':'other',redirectedFromClass:previous?originClass(previous.url()):null,redirectedFromStatus:prior?prior.status():null,redirectTargetClass:location?originClass(new URL(location,r.url()).href):null})}catch{}});

 out.browserDiagnostics=[];page.on('console',m=>{if(m.type()==='error'&&/content.security.policy|refused to/i.test(m.text()))out.browserDiagnostics.push({reason:'browser_csp_rejection'})});page.on('requestfailed',r=>{const e=r.failure()?.errorText||'';out.browserDiagnostics.push({originClass:originClass(r.url()),resourceType:r.resourceType(),reason:/^net::ERR_[A-Z0-9_]+$/.test(e)?e:'request_failed'})});
 out.cookieResponses=[];page.on('response',async r=>{try{for(const h of await r.headersArray()){if(h.name.toLowerCase()!=='set-cookie')continue;const parts=h.value.split(';');const kind=parts[0].startsWith('code-server-session=')?'editor':parts[0].startsWith('excalidraw_local_vscode_gate=')?'gateway':null;if(kind)out.cookieResponses.push({kind,status:r.status(),secure:parts.slice(1).some(x=>x.trim().toLowerCase()==='secure'),httpOnly:parts.slice(1).some(x=>x.trim().toLowerCase()==='httponly'),partitioned:parts.slice(1).some(x=>x.trim().toLowerCase()==='partitioned'),sameSiteNone:parts.slice(1).some(x=>x.trim().toLowerCase()==='samesite=none')})}}catch{}});
 page.on('response',r=>{try{const u=new URL(r.url());if(u.origin===p.origin&&['/','/login','/_local-gateway-login'].includes(u.pathname))out.responses.push({route:u.pathname,status:r.status(),method:r.request().method(),originRequestId:/^[a-f0-9]{32}$/.test(r.headers()['x-l1-origin-request-id']||'')?r.headers()['x-l1-origin-request-id']:null})}catch{}});
 page.on('websocket',w=>{w.on('framesent',()=>out.websocket.sent++);w.on('framereceived',()=>out.websocket.received++)});
 phase('local_parent_navigation');await page.goto('http://127.0.0.1:43000');phase('cross_site_gateway_login');const frame=page.frameLocator('iframe');const observed=await frame.locator('input[name="passphrase"]').evaluate(n=>{const w=n.ownerDocument.defaultView;return {declared:w.location.origin,security:w.origin}});iframeDocumentOrigin=observed.declared;iframeSecurityOrigin=observed.security;out.iframeOrigin=originDiagnostic(iframeDocumentOrigin,p.origin,['http://127.0.0.1:43000']);await frame.locator('input[name="passphrase"]').fill(p.gatewayPassword);await frame.locator('[type="submit"]').click();
 await frame.locator('input[name="password"]').waitFor();phase('existing_code_server_password_login');await frame.locator('input[name="password"]').fill(p.editorPassword);await frame.locator('[type="submit"]').click();
 phase('real_workbench_loading');await frame.locator('.monaco-workbench').waitFor({timeout:90000});out.checks.workbenchLoaded=true;
 await page.waitForTimeout(4000);
 out.cookies=(await ctx.cookies()).filter(c=>['code-server-session','excalidraw_local_vscode_gate'].includes(c.name)).map(c=>({name:c.name,secure:c.secure,httpOnly:c.httpOnly,sameSite:c.sameSite,partitioned:!!c.partitionKey}));
 out.checks.partitionedEditorCookie=out.cookies.some(c=>c.name==='code-server-session'&&c.secure&&c.httpOnly&&c.sameSite==='None'&&c.partitioned);
 out.checks.bidirectionalFrames=out.websocket.sent>0&&out.websocket.received>0;
 out.passed=out.checks.workbenchLoaded&&out.checks.partitionedEditorCookie&&out.checks.bidirectionalFrames;
 phase(out.passed?'proxy_chain_passed':'proxy_chain_incomplete');
 }catch(e){out.firstFailurePhase=out.phase;out.errorType=e.name;out.reason=/^[a-z_]{1,64}$/.test(e.message)?e.message:'bounded_browser_step_failed';out.passed=false;save()}finally{if(ctx){try{out.cookies=(await ctx.cookies()).filter(c=>['code-server-session','excalidraw_local_vscode_gate'].includes(c.name)).map(c=>({name:c.name,secure:c.secure,httpOnly:c.httpOnly,sameSite:c.sameSite,partitioned:!!c.partitionKey}))}catch{}}p.gatewayPassword='';p.editorPassword='';if(browser)await browser.close().catch(()=>{});if(board){board.closeAllConnections?.();board.close()}save()}})();
