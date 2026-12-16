const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
let handler, upgrade, requested, lastUpstream;
const audit=[];
const upstream = () => Object.assign(new EventEmitter(), {end(){}, destroy(){}});
let source = fs.readFileSync(__dirname+'/openlabs-local-vscode-gateway.mjs','utf8')
 .replace(/^import .*;\n/gm,'').replaceAll('import.meta.url', '"file:///offline/gateway.mjs"');
const context = {
 appendFileSync:(path,line)=>audit.push(JSON.parse(line)),
 readFileSync:()=>Buffer.from("offline-source"),createHash:crypto.createHash,
 http: {createServer(fn) {handler=fn; return {on(name,fn){if(name==='upgrade')upgrade=fn;},listen(){},close(){}};}},
 https: {request(options, cb){requested=options;return lastUpstream=upstream();}},
 execFileSync: () => JSON.stringify({url:'https://preview.openlabs.live/?capability=offline',expiresAt:new Date(Date.now()+60000).toISOString(),stateDirectory:'/offline',sandboxState:'started'}),
 fileURLToPath: ()=>'/offline', randomBytes:crypto.randomBytes, timingSafeEqual:crypto.timingSafeEqual,
 process:{env:{LOCAL_VSCODE_GATEWAY_PASSWORD:'offline-test-password'},on(){},exit(){throw Error('unexpected exit');}},
 setTimeout:()=>({unref(){}}),URL,URLSearchParams,Buffer,Date,Map,Number,console:{log(){},error(){}}
};
vm.runInNewContext(source,context);
function request(url='/',method='GET', extra={}){
 return Object.assign(new EventEmitter(), {url,method,headers:{host:'127.0.0.1:3001',...extra},pipe(){},destroy(){}});
}
function response(){return {headers:{},setHeader(k,v){this.headers[k]=v;},end(body){this.body=body;this.writableEnded=true;}};}
let req=request(),res=response();handler(req,res);assert.equal(res.statusCode,401);
const challenge=res.body.match(/name="challenge" value="([^"]+)"/)[1];
req=request('/_local-gateway-login','POST',{'content-type':'application/x-www-form-urlencoded',origin:'null'});
res=response();handler(req,res);
const form=new URLSearchParams({challenge,passphrase:'offline-test-password'}).toString();
req.emit('data',Buffer.from(form));req.emit('end');assert.equal(res.statusCode,303);
const cookie=res.headers['Set-Cookie'].split(';')[0];
assert.match(res.headers['Set-Cookie'],/HttpOnly; SameSite=Strict/);
req=request('/_local-gateway-login','POST',{'content-type':'application/x-www-form-urlencoded',origin:'null'});
res=response();handler(req,res);req.emit('data',Buffer.from(form));req.emit('end');assert.equal(res.statusCode,403);
req=request('/login','GET',{cookie});res=response();handler(req,res);
assert.equal(requested.hostname,'preview.openlabs.live');
assert.equal(requested.path,'/login?capability=offline');
assert.ok(!requested.headers.cookie?.includes('excalidraw_local_vscode_gate'));
let result;const socket={end(v){result=v;}};
upgrade(request('/', 'GET', {origin:'http://127.0.0.1:3001'}), socket, Buffer.alloc(0));
assert.match(result,/401 Unauthorized/);
upgrade(request('/', 'GET', {origin:'http://evil.invalid',cookie}), socket,Buffer.alloc(0));
assert.match(result,/403 Forbidden/);
console.log('Offline gateway authentication, challenge replay, proxy routing and WebSocket rejection checks passed.');

const client=Object.assign(new EventEmitter(),{write(){},end(){},pipe(){return this;},bytesRead:12,bytesWritten:34});
const remote=Object.assign(new EventEmitter(),{write(){},destroy(){},pipe(){return this;},bytesRead:56,bytesWritten:78});
upgrade(request('/', 'GET', {origin:'http://127.0.0.1:3001',cookie}), client,Buffer.alloc(0));
lastUpstream.emit('upgrade',{statusCode:101,statusMessage:'Switching Protocols',rawHeaders:[]},remote,Buffer.alloc(0));
remote.emit('close',false);client.emit('close',false);
assert.ok(audit.some(x=>x.event==='ws_handshake_accepted' && x.status===101));
assert.ok(audit.some(x=>x.event==='ws_client_closed' && x.upgraded===true));
assert.ok(!JSON.stringify(audit).includes(cookie));
assert.ok(!JSON.stringify(audit).includes('capability=offline'));
console.log('WebSocket accepted-handshake/after-upgrade closure distinction and metadata-only logging passed.');
