// The public origin is supplied only by the pinned provider's validated preview response.
function createAuthorityPolicy(publicOrigin) {
  const parsed=new URL(publicOrigin);
  if(parsed.protocol!=='https:' || parsed.origin!==publicOrigin || parsed.username || parsed.password || parsed.port)throw Error('invalid_public_origin');
  const internalHosts=new Set(['localhost:8092','127.0.0.1:8092','[::1]:8092']);
  const permitsHost=host=>typeof host==='string'&&internalHosts.has(host);
  const permitsOrigin=origin=>origin===publicOrigin;
  // This only defers to the existing nonce+password handler; it is not authorization.
  const mayValidateOpaqueLogin=(req,pathname)=>permitsHost(req.headers.host)&&req.method==='POST'&&pathname==='/_local-gateway-login'&&req.headers.origin==='null';
  function upstreamHeaders(incoming){
    const headers={};
    for(const [key,value] of Object.entries(incoming)){
      const lower=key.toLowerCase();
      if(value===undefined || lower==='host' || lower==='forwarded' || lower==='x-original-host' || lower.startsWith('x-forwarded-'))continue;
      headers[lower]=value;
    }
    headers.host=parsed.host;
    headers['x-forwarded-host']=parsed.host;
    headers['x-forwarded-proto']='https';
    headers['x-forwarded-for']='127.0.0.1';
    return headers;
  }
  return {permitsHost,permitsOrigin,upstreamHeaders,mayValidateOpaqueLogin};
}
module.exports={createAuthorityPolicy};
