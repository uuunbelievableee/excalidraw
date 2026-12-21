// Pure classification: no raw host, header, URL, address or stable host hash leaves this function.
function hostMapping(req, expectedOrigin) {
  const expected = new URL(expectedOrigin);
  const norm = s => s.toLowerCase().replace(/\.$/, '');
  const parse = value => {
    if (typeof value !== 'string' || value.length > 1024 || /[\s,@\\/?#]/.test(value)) return null;
    try {
      const u = new URL('http://' + value);
      if (u.username || u.password || !u.hostname) return null;
      const portMatch=/:([0-9]+)$/.exec(value);
      return {host:u.host, hostname:u.hostname, port:portMatch?Number(portMatch[1]):null};
    } catch { return null; }
  };
  const classify = value => {
    const h = parse(value);
    return {present:typeof value==='string'&&value.length>0, valid:!!h,
      exactExpected:typeof value==='string'&&value===expected.host,
      hostnameMatchesExpected:!!h&&norm(h.hostname)===norm(expected.hostname),
      explicitPort:h?.port??null,
      explicitPortMatchesExpected:!!h&&h.port===(expected.port?Number(expected.port):null),
      matchesLoopbackLiteral:!!h&&['localhost','127.0.0.1','[::1]'].includes(norm(h.hostname)),
      portMatchesListener:!!h&&h.port===req.socket?.localPort};
  };
  const chain = value => {
    if(typeof value!=='string'||value.length>4096)return {present:!!value,valid:false};
    const values=value.split(',').map(s=>s.trim());
    if(values.length>8)return {present:true,valid:false};
    return {present:true,valid:true,count:values.length,first:classify(values[0]),last:classify(values[values.length-1])};
  };
  const forwarded=req.headers?.forwarded;
  let fwdHosts=[];
  if(typeof forwarded==='string'&&forwarded.length<=4096){
    for(const entry of forwarded.split(',').slice(0,8)){
      const m=/(?:^|;)\s*host=(?:"([^"\r\n]+)"|([^;\s]+))/i.exec(entry);
      if(m)fwdHosts.push(m[1]||m[2]);
    }
  }
  const proto=req.headers?.['x-forwarded-proto'];
  return {event:'host_mapping',incoming:classify(req.headers?.host),
    expected:{present:true,https:expected.protocol==='https:',effectivePort:Number(expected.port||443)},
    listenerPort:Number.isInteger(req.socket?.localPort)?req.socket.localPort:null,
    forwardedHost:chain(req.headers?.['x-forwarded-host']),
    originalHost:classify(req.headers?.['x-original-host']),
    forwarded:chain(fwdHosts.length?fwdHosts.join(','):undefined),
    forwardedProto:proto==='https'?'https':proto==='http'?'http':proto===undefined?'absent':'other',
    forwardedHeadersTrusted:false,
    originPresent:typeof req.headers?.origin==='string',originMatchesExpected:req.headers?.origin===expectedOrigin};
}
module.exports = {hostMapping};
