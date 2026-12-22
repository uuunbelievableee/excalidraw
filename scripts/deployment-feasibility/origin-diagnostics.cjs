// Comparison only. Never returns an Origin value, host, URL, referrer or stable hash.
function originDiagnostic(value, publicOrigin, parentOrigins=[], iframeOrigin) {
  const present=typeof value==='string'&&value.length>0;
  const opaque=value==='null';
  let parsed=null;
  if(present&&!opaque&&value.length<=2048){try{const u=new URL(value);if(!u.username&&!u.password&&u.origin===value)parsed=u}catch{}}
  return {present,opaque,canonical:!!parsed,
    scheme:parsed?.protocol==='https:'?'https':parsed?.protocol==='http:'?'http':present?'other':'absent',
    effectivePort:parsed&&['http:','https:'].includes(parsed.protocol)?Number(parsed.port||(parsed.protocol==='https:'?443:80)):null,
    matchesConfiguredPublic:present&&value===publicOrigin,
    matchesParent:present&&parentOrigins.includes(value),
    matchesIframe:typeof iframeOrigin==='string'&&present&&value===iframeOrigin,
    matchesKnownInternalHttp:present&&['http://localhost:8092','http://127.0.0.1:8092','http://[::1]:8092'].includes(value),
    loopbackHostname:!!parsed&&['localhost','127.0.0.1','[::1]'].includes(parsed.hostname)};
}
module.exports={originDiagnostic};
