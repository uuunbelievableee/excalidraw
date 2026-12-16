// Regression for the observed upstream 403: preserve a matching app authority.
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {EventEmitter}=require('node:events');
const raw=fs.readFileSync(__dirname+'/../openlabs-local-vscode-gateway.mjs','utf8');
function forwarded(source,host){
 let handler,upgrade,options;
 const context={appendFileSync(){},readFileSync:()=>Buffer.from('fixture'),createHash:crypto.createHash,randomBytes:crypto.randomBytes,timingSafeEqual:crypto.timingSafeEqual,fileURLToPath:()=>'/offline/gateway.mjs',
 http:{createServer(fn){handler=fn;return {on(name,fn){if(name==='upgrade')upgrade=fn;},listen(){}};}},
 https:{request(opts){options=opts;return Object.assign(new EventEmitter(),{end(){}});}},
 execFileSync:()=>JSON.stringify({url:'https://preview.openlabs.live/?capability=fixture',expiresAt:new Date(Date.now()+60000).toISOString(),stateDirectory:'/offline'}),
 process:{pid:1,env:{LOCAL_VSCODE_GATEWAY_PASSWORD:'offline-fixture-password'},on(){},exit(){throw Error('exit');}},setTimeout:()=>({unref(){}}),URL,URLSearchParams,Buffer,Date,Map,Number,console:{log(){},error(){}}};
 vm.runInNewContext(source.replace(/^import .*;\n/gm,'').replaceAll('import.meta.url','"file:///offline/gateway.mjs"'),context);
 const req=(url='/',method='GET',headers={})=>Object.assign(new EventEmitter(),{url,method,headers:{host,...headers},pipe(){}});
 const res=()=>({headers:{},setHeader(k,v){this.headers[k]=v;},end(body){this.body=body;}});
 let r=res();handler(req(),r);const challenge=r.body.match(/name="challenge" value="([^"]+)"/)[1];
 const login=req('/_local-gateway-login','POST',{'content-type':'application/x-www-form-urlencoded',origin:'null'});r=res();handler(login,r);
 login.emit('data',Buffer.from(new URLSearchParams({challenge,passphrase:'offline-fixture-password'}).toString()));login.emit('end');
 const cookie=r.headers['Set-Cookie'].split(';')[0];
 const socket=Object.assign(new EventEmitter(),{end(){}});
 upgrade(req('/','GET',{origin:'http://'+host,cookie:cookie+'; code-server-session=fixture','x-forwarded-host':'attacker.invalid'}),socket,Buffer.alloc(0));
 assert.ok(options);assert.ok(!options.headers.cookie.includes('excalidraw_local_vscode_gate'));
 return options;
}
const old=forwarded(raw,'127.0.0.1:3001');
const reviewed=raw.replace('  if (headers.origin) headers.origin = preview.origin;\n','');
for(const host of ['127.0.0.1:3001','localhost:3001']){
 const next=forwarded(reviewed,host);
 assert.equal(next.hostname,'preview.openlabs.live');assert.equal(next.headers.host,'preview.openlabs.live');
 assert.equal(next.headers.origin,'http://'+host);assert.equal(next.headers['x-forwarded-host'],host);
 assert.equal(next.headers['x-forwarded-proto'],'http');
}
if(raw.includes('if (headers.origin) headers.origin = preview.origin'))assert.notEqual(new URL(old.headers.origin).host,old.headers['x-forwarded-host']);
else assert.equal(new URL(old.headers.origin).host,old.headers['x-forwarded-host']);
console.log('Origin regression passed for 127.0.0.1 and localhost; transport host remains fixed; gateway cookie remains private.');
