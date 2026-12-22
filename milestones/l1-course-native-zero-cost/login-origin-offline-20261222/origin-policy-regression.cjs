const fs=require('fs'),path=require('path'),http=require('http'),net=require('net'),cp=require('child_process'),crypto=require('crypto');
const root='/Users/unbelievable/projects/AI-Builder/excalidraw',dir=__dirname;
const {chromium}=require(require.resolve('playwright',{paths:[root]}));
const {WebSocket}=require(require.resolve('ws',{paths:[root]}));
const password=crypto.randomBytes(32).toString('hex'),editorPassword=crypto.randomBytes(32).toString('hex');
const origin='https://localhost',base='http://localhost:8092',out={passed:false,checks:{},clientOrigins:[],serverOrigins:[]};
let browser,board;const children=[];
const save=()=>fs.writeFileSync(path.join(dir,'origin-policy-result.json'),JSON.stringify(out,null,2),{mode:0o600});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function post(originValue,challenge,pass=password,cookie){const headers={'Content-Type':'application/x-www-form-urlencoded'};if(originValue!==undefined)headers.Origin=originValue;if(cookie)headers.Cookie=cookie;return fetch(base+'/_local-gateway-login',{method:'POST',headers,body:new URLSearchParams({challenge,passphrase:pass}),redirect:'manual'})}
async function challenge(){const r=await fetch(base);const html=await r.text();return /name="challenge" value="([^"]+)"/.exec(html)[1]}
async function socketStatus(originValue,cookie){return new Promise(resolve=>{let done=false;const ws=new WebSocket(base.replace('http:','ws:'),{origin:originValue,headers:cookie?{Cookie:cookie}:{}});const finish=code=>{if(done)return;done=true;clearTimeout(t);ws.terminate();resolve(code)};const t=setTimeout(()=>finish(null),4000);ws.on('unexpected-response',(_,r)=>{const code=r.statusCode;r.destroy();finish(code)});ws.on('open',()=>finish(101));ws.on('error',()=>finish(null))})}
(async()=>{try{
 for(const port of [8080,8092,43000])await new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',()=>reject(Error('test_port_busy')));s.listen(port,'127.0.0.1',()=>s.close(resolve))});
 fs.mkdirSync(path.join(dir,'origin-home'),{recursive:true,mode:0o700});
 const binary=path.join(dir,'code-server-4.146.0-macos-arm64/bin/code-server');
 children.push(cp.spawn(binary,['--bind-addr','127.0.0.1:8080','--auth','password','--disable-telemetry','--disable-update-check',path.join(dir,'origin-home')],{env:{PATH:process.env.PATH,HOME:path.join(dir,'origin-home'),PASSWORD:editorPassword},stdio:'ignore',detached:true}));
 for(let i=0;i<80;i++){try{if((await fetch('http://127.0.0.1:8080/login')).status===200)break}catch{}if(i===79)throw Error('real_editor_not_ready');await pause(250)}
 const config=path.join(dir,'origin-proxy-config.json');fs.writeFileSync(config,JSON.stringify({origin,password}),{mode:0o600});
 const log=path.join(dir,'origin-proxy.log'),fd=fs.openSync(log,'w',0o600);
 children.push(cp.spawn(process.execPath,[path.join(root,'scripts/deployment-feasibility/internal-proxy-experiment.mjs'),config],{env:{PATH:process.env.PATH},stdio:['ignore',fd,fd],detached:true}));
 for(let i=0;i<40;i++){try{if((await fetch(base)).status===401)break}catch{}if(i===39)throw Error('proxy_not_ready');await pause(250)}
 out.checks.nullWithoutNonce=(await post('null','')).status;
 out.checks.nullWithInvalidNonce=(await post('null','invalid')).status;
 out.checks.nullWrongPassword=(await post('null',await challenge(),'wrong')).status;
 const nonce=await challenge();const accepted=await post('null',nonce);out.checks.nullWithNonceAndPassword=accepted.status;const cookie=accepted.headers.get('set-cookie')?.split(';')[0];
 out.checks.nonceReplay=(await post('null',nonce)).status;
 out.checks.parentOrigin=(await post('http://127.0.0.1:43000',await challenge())).status;
 out.checks.missingOrigin=(await post(undefined,await challenge())).status;
 out.checks.anonymousResource=(await fetch(base+'/manifest.json')).status;
 out.checks.nullOtherPath=(await fetch(base+'/login',{method:'POST',headers:{Origin:'null',Cookie:cookie},body:'password=wrong'})).status;
 out.checks.nullWs=await socketStatus('null',cookie);out.checks.anonymousWs=await socketStatus(origin);out.checks.wrongOriginWs=await socketStatus('https://untrusted.invalid',cookie);
 board=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end('<iframe sandbox="allow-scripts allow-same-origin allow-forms" style="width:100vw;height:100vh" src="http://localhost:8092/"></iframe>')});await new Promise(r=>board.listen(43000,'127.0.0.1',r));
 browser=await chromium.launch({channel:'chrome',headless:true,proxy:{server:'http://127.0.0.1:7890',bypass:'<-loopback>,127.0.0.1,localhost'}});const ctx=await browser.newContext(),page=await ctx.newPage();page.setDefaultTimeout(15000);
 const {originDiagnostic}=require(path.join(root,'scripts/deployment-feasibility/origin-diagnostics.cjs'));
 page.on('request',async r=>{if(r.method()==='POST'&&new URL(r.url()).pathname==='/_local-gateway-login')out.clientOrigins.push(originDiagnostic((await r.allHeaders()).origin,origin,['http://127.0.0.1:43000'],'http://localhost:8092'))});
 await page.goto('http://127.0.0.1:43000');const frame=page.frameLocator('iframe');await frame.locator('input[name=passphrase]').fill(password);await frame.locator('[type=submit]').click();await frame.locator('input[name=password]').waitFor();out.checks.realCodeServerLoginReached=true;
 out.serverOrigins=fs.readFileSync(log,'utf8').split('\n').flatMap(line=>{try{const x=JSON.parse(line);return x.event==='login_origin'?[x]:[]}catch{return []}});
 out.passed=out.checks.nullWithoutNonce===403&&out.checks.nullWithInvalidNonce===403&&out.checks.nullWrongPassword===401&&out.checks.nullWithNonceAndPassword===303&&out.checks.nonceReplay===403&&out.checks.parentOrigin===403&&out.checks.missingOrigin===403&&out.checks.anonymousResource===401&&out.checks.nullOtherPath===403&&out.checks.nullWs===403&&out.checks.anonymousWs===401&&out.checks.wrongOriginWs===403&&out.checks.realCodeServerLoginReached;
 }catch(e){out.passed=false;out.errorType=e.name;out.reason=/^[a-z_]{1,64}$/.test(e.message)?e.message:'bounded_local_validation_failed'}finally{if(browser)await browser.close().catch(()=>{});if(board){board.closeAllConnections?.();board.close()}for(const c of children)if(c.pid)try{process.kill(-c.pid,'SIGTERM')}catch{}save();console.log(JSON.stringify({passed:out.passed,checks:out.checks,reason:out.reason}))}})();
