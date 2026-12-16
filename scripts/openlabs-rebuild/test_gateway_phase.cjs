const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {EventEmitter}=require('node:events');
const raw=fs.readFileSync(__dirname+'/../openlabs-local-vscode-gateway.mjs');
const source=raw.toString().replace(/^import .*;\n/gm,'').replaceAll('import.meta.url','"file:///offline/gateway.mjs"');
let phase='standalone',handler,upgrade,lastUpstream;const events=[];
const context={appendFileSync:(p,line)=>events.push(JSON.parse(line)),readFileSync:p=>p.endsWith('experiment-phase.json')?JSON.stringify({phase}):raw,
 createHash:crypto.createHash,randomBytes:crypto.randomBytes,timingSafeEqual:crypto.timingSafeEqual,fileURLToPath:()=>'/offline/gateway.mjs',
 http:{createServer(fn){handler=fn;return {on(name,fn){if(name==='upgrade')upgrade=fn;},listen(){}};}},
 https:{request(){return lastUpstream=Object.assign(new EventEmitter(),{end(){},destroy(){}});}},
 execFileSync:()=>JSON.stringify({url:'https://preview.openlabs.live/?capability=private-fixture',expiresAt:new Date(Date.now()+3600000).toISOString(),stateDirectory:'/offline',createdAt:'fixture',sandboxState:'started'}),
 process:{pid:4321,env:{LOCAL_VSCODE_GATEWAY_PASSWORD:'offline-fixture-password'},on(){},exit(){throw Error('exit');}},
 setTimeout:()=>({unref(){}}),URL,URLSearchParams,Buffer,Date,Map,Number,console:{log(){},error(){}}};
vm.runInNewContext(source,context);
function req(url='/',method='GET',headers={}){return Object.assign(new EventEmitter(),{url,method,headers:{host:'127.0.0.1:3001',...headers},pipe(){}});}
function res(){return {headers:{},setHeader(k,v){this.headers[k]=v;},end(body){this.body=body;}};}
let r=res();handler(req(),r);const challenge=r.body.match(/name="challenge" value="([^"]+)"/)[1];
const login=req('/_local-gateway-login','POST',{'content-type':'application/x-www-form-urlencoded',origin:'null'});r=res();handler(login,r);
login.emit('data',Buffer.from(new URLSearchParams({challenge,passphrase:'offline-fixture-password'}).toString()));login.emit('end');const cookie=r.headers['Set-Cookie'].split(';')[0];
const socket=()=>Object.assign(new EventEmitter(),{write(){},end(){},destroy(){},pipe(){return this;},bytesRead:1,bytesWritten:2});
const c1=socket(),u1=socket();upgrade(req('/','GET',{origin:'http://127.0.0.1:3001',cookie}),c1,Buffer.alloc(0));lastUpstream.emit('upgrade',{statusCode:101,statusMessage:'OK',rawHeaders:[]},u1,Buffer.alloc(0));
phase='embedded';const c2=socket(),u2=socket();upgrade(req('/','GET',{origin:'http://127.0.0.1:3001',cookie}),c2,Buffer.alloc(0));lastUpstream.emit('upgrade',{statusCode:101,statusMessage:'OK',rawHeaders:[]},u2,Buffer.alloc(0));
phase='verification';u1.emit('close',false);u2.emit('error',{code:'EPIPE'});
assert.equal(events.find(x=>x.event==='process_start').sourceSHA256,crypto.createHash('sha256').update(raw).digest('hex'));
assert.equal(events.find(x=>x.event==='ws_upstream_closed'&&x.id===1).phase,'standalone');
assert.equal(events.find(x=>x.event==='ws_upstream_socket_error'&&x.id===2).phase,'embedded');
assert.equal(events.find(x=>x.event==='ws_upstream_socket_error'&&x.id===2).code,'EPIPE');
assert.ok(!JSON.stringify(events).includes(cookie));assert.ok(!JSON.stringify(events).includes('private-fixture'));
console.log('New checks passed: startup source hash; immutable per-connection experiment phase; socket error direction; metadata-only records.');
