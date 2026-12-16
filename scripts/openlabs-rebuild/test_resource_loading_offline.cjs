// Real loopback HTTP clients/servers around the unchanged gateway in a VM.
// HTTPS preview acquisition and TLS transport are replaced only in this fixture.
const fs=require('node:fs'),vm=require('node:vm'),http=require('node:http'),crypto=require('node:crypto');
const assert=require('node:assert/strict'),{performance}=require('node:perf_hooks');
const raw=fs.readFileSync(__dirname+'/../openlabs-local-vscode-gateway.mjs');
const source=raw.toString().replace(/^import .*;\n/gm,'').replaceAll('import.meta.url','"file:///fixture/gateway.mjs"');
const types={'/workbench.js':'application/javascript','/layout.contribution.darwin.js':'application/javascript','/webWorkerExtensionHostIframe.html':'text/html','/2026-light.json':'application/json','/vs-seti-icon-theme.json':'application/json'};
const upstreamArrivals=[],gatewayArrivals=[],rows=[],servers=[],sockets=new Set();
function track(s){s.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});servers.push(s);return s;}
function listen(s){return new Promise(resolve=>s.listen(0,'127.0.0.1',()=>resolve(s.address().port)));}
async function makeGateway(upstreamPort){
 let server,offset=0;
 class Clock extends Date{static now(){return Date.now()+offset;}}
 const context={appendFileSync(){},readFileSync:()=>raw,createHash:crypto.createHash,randomBytes:crypto.randomBytes,timingSafeEqual:crypto.timingSafeEqual,fileURLToPath:()=>'/fixture/gateway.mjs',
  http:{createServer(handler){server=track(http.createServer((req,res)=>{gatewayArrivals.push(new URL(req.url,'http://fixture').pathname);handler(req,res);}));const original=server.listen.bind(server);server.listen=(_port,_host,cb)=>original(0,'127.0.0.1',cb);return server;}},
  https:{request(options,callback){return http.request({...options,hostname:'127.0.0.1',port:upstreamPort,agent:false},callback);}},
  execFileSync:()=>JSON.stringify({url:'https://preview.openlabs.live/?capability=fixture-only',expiresAt:new Date(Date.now()+3600000).toISOString(),stateDirectory:'/fixture',sandboxState:'started'}),
  process:{pid:1,env:{LOCAL_VSCODE_GATEWAY_PASSWORD:'offline-fixture-password'},on(){},exit(){throw Error('fixture exit');}},
  setTimeout:()=>({unref(){}}),URL,URLSearchParams,Buffer,Date:Clock,Map,Number,console:{log(){},error(){}}};
 vm.runInNewContext(source,context);
 if(!server.listening)await new Promise(resolve=>server.once('listening',resolve));
 return {port:server.address().port,expire(){offset=31*60*1000;}};
}
function request(port,path,{cookie,method='GET',body,abortBeforeSend=false,abortAfterMs}={}){
 return new Promise(resolve=>{
  const start=performance.now();let done=false,headersSeen=false;
  const finish=data=>{if(done)return;done=true;resolve({...data,headersSeen,elapsedMs:+(performance.now()-start).toFixed(2)});};
  const req=http.request({hostname:'127.0.0.1',port,path,method,agent:false,headers:{host:'127.0.0.1:3001',origin:'http://127.0.0.1:3001',...(cookie?{cookie}:{}),...(body?{'content-type':'application/x-www-form-urlencoded'}:{})}},res=>{
   headersSeen=true;let text='';res.on('data',b=>text+=b);res.on('end',()=>finish({status:res.statusCode,mime:res.headers['content-type']??null,headers:res.headers,body:text}));res.on('error',e=>finish({error:e.code}));
  });
  req.on('error',e=>finish({status:null,error:e.code}));
  if(abortBeforeSend){req.destroy();return;}
  req.end(body);
  if(abortAfterMs!==undefined)setTimeout(()=>req.destroy(),abortAfterMs);
 });
}
async function login(port){
 const page=await request(port,'/');const challenge=page.body.match(/name="challenge" value="([^"]+)"/)[1];
 const reply=await request(port,'/_local-gateway-login',{method:'POST',body:new URLSearchParams({challenge,passphrase:'offline-fixture-password'}).toString()});
 assert.equal(reply.status,303);return reply.headers['set-cookie'][0].split(';')[0];
}
function record(name,r,extra={}){rows.push({name,status:r.status??null,mime:r.mime??null,headersSeen:r.headersSeen,error:r.error??null,elapsedMs:r.elapsedMs,...extra});}
(async()=>{
 const upstream=track(http.createServer((req,res)=>{
  const url=new URL(req.url,'http://fixture');upstreamArrivals.push(url.pathname);
  if(url.searchParams.get('case')==='reset'){req.socket.destroy();return;}
  if(url.searchParams.get('case')==='delayed'){setTimeout(()=>{if(!res.destroyed){res.writeHead(200,{'content-type':'text/html'});res.end('fixture');}},120);return;}
  const mime=types[url.pathname]||'text/plain';res.writeHead(200,{'content-type':mime,'content-security-policy':"default-src 'self'; script-src 'self'; frame-ancestors 'self'"});res.end(mime.includes('json')?'{}':mime.includes('javascript')?'/* fixture */':'<!doctype html><title>fixture</title>');
 }));
 const upstreamPort=await listen(upstream),gateway=await makeGateway(upstreamPort);
 let r=await request(gateway.port,'/');assert.equal(r.status,401);assert.match(r.mime,/text\/html/);record('unauthenticated_root_challenge',r);
 const cookie=await login(gateway.port);
 for(const [path,mime] of Object.entries(types)){
  r=await request(gateway.port,path,{cookie});assert.equal(r.status,200);assert.equal(r.mime,mime);assert.match(r.headers['content-security-policy'],/script-src 'self'/);record('authenticated_'+path,r);
 }
 const before=upstreamArrivals.length;r=await request(gateway.port,'/workbench.js',{cookie:'expired-fixture-cookie=invalid'});assert.equal(r.status,401);assert.match(r.mime,/text\/html/);assert.equal(upstreamArrivals.length,before);record('invalid_session_script_receives_login_html',r);
 const restarted=await makeGateway(upstreamPort);r=await request(restarted.port,'/',{cookie});assert.equal(r.status,401);record('old_cookie_after_gateway_restart',r);
 gateway.expire();r=await request(gateway.port,'/workbench.js',{cookie});assert.equal(r.status,401);record('expired_session_script',r);
 const fresh=await makeGateway(upstreamPort),freshCookie=await login(fresh.port);
 r=await request(fresh.port,'/webWorkerExtensionHostIframe.html?case=reset',{cookie:freshCookie});assert.equal(r.status,502);assert.equal(r.headersSeen,true);record('upstream_reset_before_headers',r);
 let g=gatewayArrivals.length,u=upstreamArrivals.length;
 r=await request(fresh.port,'/webWorkerExtensionHostIframe.html',{cookie:freshCookie,abortBeforeSend:true});await new Promise(resolve=>setTimeout(resolve,30));assert.equal(gatewayArrivals.length,g);assert.equal(upstreamArrivals.length,u);assert.equal(r.headersSeen,false);record('client_cancel_before_sending',r,{gatewayReached:false,upstreamReached:false});
 g=gatewayArrivals.length;u=upstreamArrivals.length;
 r=await request(fresh.port,'/webWorkerExtensionHostIframe.html?case=delayed',{cookie:freshCookie,abortAfterMs:20});assert.equal(r.headersSeen,false);assert.equal(gatewayArrivals.length,g+1);assert.equal(upstreamArrivals.length,u+1);record('client_cancel_after_gateway_arrival',r,{gatewayReached:true,upstreamReached:true});
 const parallel=await Promise.all(Array.from({length:2},()=>Promise.all(Object.keys(types).map(path=>request(fresh.port,path,{cookie:freshCookie})))));
 assert.ok(parallel.flat().every(x=>x.status===200));rows.push({name:'two_concurrent_fixture_instances',requests:parallel.flat().length,allStatus200:true});
 const port=upstreamPort; // a closed listener gives a real ECONNREFUSED client error.
 await new Promise(resolve=>upstream.close(resolve));r=await request(port,'/workbench.js');assert.equal(r.status,null);assert.equal(r.error,'ECONNREFUSED');record('connection_refused_no_listener',r);
 const report={mode:'local_http_transport_simulation_only',cloudRequests:0,productionGatewayModified:false,browserDevToolsUsed:false,rows};
 if(process.argv[2])fs.writeFileSync(process.argv[2],JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(()=>{for(const s of sockets)s.destroy();for(const s of servers)s.close();});
