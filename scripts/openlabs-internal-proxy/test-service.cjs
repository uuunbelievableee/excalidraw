const assert=require('node:assert/strict');
const http=require('node:http');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {WebSocketServer,WebSocket}=require('ws');
const {once}=require('node:events');
const source=path.join(__dirname,'service.mjs');
const origin='https://official-preview.example.test';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'internal-proxy-regression-'));
const file=path.join(root,'config.json');
const config={origin,password:'fixture-password-'.repeat(4),parentOrigins:['https://board.example.test'],runId:'a'.repeat(32),stopAtMs:Date.now()+60_000,expiresAtMs:Date.now()+60_000};
const save=()=>{const p=file+'.next';fs.writeFileSync(p,JSON.stringify(config),{mode:0o600});fs.renameSync(p,file)};
const request=(url='/',options={})=>new Promise((resolve,reject)=>{const req=http.request({host:'127.0.0.1',port:8092,path:url,...options,headers:{Host:'localhost:8092',...options.headers}},res=>{let body='';res.on('data',c=>body+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body}))});req.on('error',reject);req.end(options.body)});
let child;let output='';let upstream;
(async()=>{
  save();
  upstream=http.createServer((req,res)=>{
    assert.equal(req.headers.host,origin.slice(8));
    assert.equal(req.headers['x-forwarded-host'],origin.slice(8));
    assert.equal(req.headers['x-forwarded-proto'],'https');
    assert.ok(!String(req.headers.cookie).includes('excalidraw_local_vscode_gate'));
    if(req.url==='/login'&&req.method==='POST'){res.writeHead(302,{'Set-Cookie':'code-server-session=upstream-fixture; Path=/; HttpOnly; SameSite=Lax',Location:'/'});res.end();return;}
    res.writeHead(String(req.headers.cookie).includes('code-server-session=upstream-fixture')?200:401,{'Content-Type':'text/html'});res.end('<title>fixture editor</title>');
  });
  const sockets=new WebSocketServer({noServer:true});
  upstream.on('upgrade',(req,socket,head)=>{
    if(!String(req.headers.cookie).includes('code-server-session=upstream-fixture')){socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');return;}
    sockets.handleUpgrade(req,socket,head,ws=>ws.on('message',m=>ws.send(m)));
  });
  upstream.listen(8080,'127.0.0.1');await once(upstream,'listening');
  child=spawn(process.execPath,[source,file],{stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',c=>output+=c);child.stderr.on('data',c=>output+=c);
  for(let i=0;;i++){try{await request();break;}catch{if(i>60)throw Error('local service readiness failed');await new Promise(r=>setTimeout(r,30));}}
  assert.equal((await request('/',{headers:{Host:'wrong.example'}})).status,403);
  const anonymous=await request();assert.equal(anonymous.status,401);assert.ok(anonymous.body.includes('name="passphrase"'));
  assert.ok(anonymous.headers['content-security-policy'].includes(config.parentOrigins[0]));
  const challenge=/name="challenge" value="([^"]+)"/.exec(anonymous.body)[1];
  const form=new URLSearchParams({challenge,passphrase:config.password}).toString();
  const login=await request('/_local-gateway-login',{method:'POST',headers:{Origin:'null','Content-Type':'application/x-www-form-urlencoded'},body:form});
  assert.equal(login.status,303);
  const cookie=login.headers['set-cookie'][0];for(const attribute of ['Secure','HttpOnly','SameSite=None','Partitioned'])assert.ok(cookie.includes(attribute));
  const gate=cookie.split(';')[0];assert.equal((await request('/',{headers:{Cookie:gate}})).status,401,'code-server auth is still enforced');
  assert.equal((await request('/login',{method:'POST',headers:{Cookie:gate,Origin:'https://wrong.example'}})).status,403);
  const codeLogin=await request('/login',{method:'POST',headers:{Cookie:gate,Origin:origin,'X-Forwarded-Host':'attacker.example','X-Forwarded-Proto':'http'}});
  assert.equal(codeLogin.status,302);const codeCookie=codeLogin.headers['set-cookie'][0];assert.ok(codeCookie.includes('SameSite=None'));assert.ok(!codeCookie.includes('SameSite=Lax'));assert.ok(codeCookie.includes('Partitioned'));
  const cookies=gate+'; '+codeCookie.split(';')[0];assert.equal((await request('/',{headers:{Cookie:cookies}})).status,200);
  const ws=new WebSocket('ws://127.0.0.1:8092/socket',{headers:{Host:'localhost:8092',Origin:origin,Cookie:cookies}});
  await once(ws,'open');const echoed=once(ws,'message');ws.send('non-sensitive-echo');assert.equal(String((await echoed)[0]),'non-sensitive-echo');ws.close();await once(ws,'close');
  config.expiresAtMs=Date.now()+50_000;save();assert.equal((await request('/',{headers:{Cookie:cookies}})).status,200,'renewal reuses auth on unchanged origin');
  config.expiresAtMs=Date.now()-1;save();assert.equal((await request('/',{headers:{Cookie:cookies}})).status,503);await once(child,'exit');
  assert.ok(output.includes('"httpStatus":101'));assert.ok(!output.includes(config.password));assert.ok(!output.includes('upstream-fixture'));
  sockets.close();console.log('PASS: auth layers, exact Host/Origin, CHIPS, HTTP, WS 101/echo, lease reload, expiry shutdown, redacted logs.');
})().catch(error=>{console.error(error.message);process.exitCode=1}).finally(()=>{if(child&&!child.killed)child.kill();if(upstream)upstream.closeAllConnections();if(upstream)upstream.close();fs.rmSync(root,{recursive:true,force:true})});
