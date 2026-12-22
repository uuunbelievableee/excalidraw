const assert=require('node:assert/strict');
const {createAuthorityPolicy}=require('./internal-proxy-authority.cjs');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const bundled=fs.readFileSync(path.join(__dirname,'internal-proxy-experiment.mjs'),'utf8').split('import http from')[0];
const actualFactory=vm.runInNewContext(bundled+'\ncreateAuthorityPolicy',{URL});
for(const factory of [createAuthorityPolicy,actualFactory]){
const publicOrigin='https://official-preview.example.test';
const policy=factory(publicOrigin);
for(const host of ['localhost:8092','127.0.0.1:8092','[::1]:8092'])assert(policy.permitsHost(host));
for(const host of ['localhost','localhost:8080','localhost:8093','127.0.0.2:8092','evil.localhost:8092','LOCALHOST:8092','localhost:8092,evil','official-preview.example.test','evil.test',undefined])assert(!policy.permitsHost(host));
assert(policy.permitsOrigin(publicOrigin));
const opaque={method:'POST',headers:{host:'localhost:8092',origin:'null'}};
assert(policy.mayValidateOpaqueLogin(opaque,'/_local-gateway-login'));
for(const path of ['/login','/api','/'])assert(!policy.mayValidateOpaqueLogin(opaque,path));
for(const req of [{...opaque,method:'GET'},{...opaque,headers:{...opaque.headers,host:'evil.test'}},{...opaque,headers:{...opaque.headers,origin:undefined}},{...opaque,headers:{...opaque.headers,origin:'https://evil.test'}}])assert(!policy.mayValidateOpaqueLogin(req,'/_local-gateway-login'));
for(const origin of ['http://official-preview.example.test','https://evil.test','null',undefined,publicOrigin+'/','https://official-preview.example.test:443'])assert(!policy.permitsOrigin(origin));
const headers=policy.upstreamHeaders({host:'localhost:8092',origin:publicOrigin,cookie:'offline-fixture','x-forwarded-host':'evil.test','x-forwarded-proto':'http','X-Forwarded-For':'external','forwarded':'host=evil.test;proto=http','x-original-host':'evil.test'});
assert.equal(headers.host,'official-preview.example.test');assert.equal(headers['x-forwarded-host'],'official-preview.example.test');assert.equal(headers['x-forwarded-proto'],'https');assert.equal(headers.origin,publicOrigin);assert.equal(headers.cookie,'offline-fixture');assert(!headers.forwarded);assert(!headers['x-original-host']);assert(!JSON.stringify(headers).includes('evil.test'));
assert(!policy.permitsHost('evil.test'));assert(!policy.permitsOrigin('https://evil.test'));
for(const origin of ['http://example.test','https://u:p@example.test','https://example.test/path','https://example.test:8092','https://example.test?token=x'])assert.throws(()=>factory(origin));
}
console.log('Authority cases passed on helper and deployed bundle: exact internal allowlist, fixed public authority, spoofed forwarding headers removed, wrong Host/Origin/config rejected.');
