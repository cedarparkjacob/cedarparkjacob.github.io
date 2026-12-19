const ALLOWED_EMAIL = "luddenjacob@gmail.com";
const MAX_REMOTE_BYTES = 5 * 1024 * 1024 * 1024;
const encoder = new TextEncoder();

function b64url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function hex(bytes) { return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join(""); }
function awsEncode(s) { return encodeURIComponent(s).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase()); }
function canonicalPath(bucket, key="") {
  return "/" + awsEncode(bucket) + (key ? "/" + key.split("/").map(awsEncode).join("/") : "");
}
function xmlDecode(s) { return s.replace(/&amp;/g,"&").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"').replace(/&apos;/g,"'"); }
function json(data,status=200,headers={}) { return new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store",...headers}}); }
function cors(request,env) {
  const origin=request.headers.get("Origin")||"";
  const allowed=origin==="https://ludden.uk"||origin==="https://www.ludden.uk";
  return allowed?{"Access-Control-Allow-Origin":origin,"Access-Control-Allow-Methods":"GET,POST,PUT,DELETE,OPTIONS","Access-Control-Allow-Headers":"Authorization,Content-Type","Access-Control-Max-Age":"86400","Vary":"Origin"}:{};
}
async function verifyGoogle(request,env) {
  const h=request.headers.get("Authorization")||"";
  const token=h.startsWith("Bearer ")?h.slice(7):"";
  if(!token) throw new Error("Sign in with Google first.");
  const r=await fetch("https://oauth2.googleapis.com/tokeninfo?id_token="+encodeURIComponent(token));
  if(!r.ok) throw new Error("Google sign-in expired. Sign in again.");
  const p=await r.json();
  if(p.aud!==env.GOOGLE_CLIENT_ID||p.iss!=="https://accounts.google.com"||p.email_verified!=="true"||String(p.email||"").toLowerCase()!==ALLOWED_EMAIL||Number(p.exp)*1000<Date.now()) throw new Error("This Google account is not authorized.");
  return p;
}
async function hmac(key,data) {
  const k=await crypto.subtle.importKey("raw",key,{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const input=typeof data==="string"?encoder.encode(data):data;
  return new Uint8Array(await crypto.subtle.sign("HMAC",k,input));
}
async function sha(data) { return hex(await crypto.subtle.digest("SHA-256",typeof data==="string"?encoder.encode(data):data)); }
async function signingKey(secret,date,region) {
  const kDate=await hmac(encoder.encode("AWS4"+secret),date);
  const kRegion=await hmac(kDate,region);
  const kService=await hmac(kRegion,"s3");
  return await hmac(kService,"aws4_request");
}
function amzDate(d) { return d.toISOString().replace(/[:-]|\.\d{3}/g,""); }
async function presign(env,method,key,expires=900,query={}) {
  const endpoint=new URL(env.B2_ENDPOINT.startsWith("http")?env.B2_ENDPOINT:"https://"+env.B2_ENDPOINT);
  const region=endpoint.hostname.split(".")[1];
  const now=new Date(), date=amzDate(now), day=date.slice(0,8), scope=day+"/"+region+"/s3/aws4_request";
  const path=canonicalPath(env.B2_BUCKET,key);
  const params={...query,"X-Amz-Algorithm":"AWS4-HMAC-SHA256","X-Amz-Credential":env.B2_KEY_ID+"/"+scope,"X-Amz-Date":date,"X-Amz-Expires":String(expires),"X-Amz-SignedHeaders":"host"};
  const canonicalQuery=Object.keys(params).sort().map(k=>awsEncode(k)+"="+awsEncode(params[k])).join("&");
  const canonicalRequest=[method,path,canonicalQuery,"host:"+endpoint.host+"\n","host","UNSIGNED-PAYLOAD"].join("\n");
  const stringToSign=["AWS4-HMAC-SHA256",date,scope,await sha(canonicalRequest)].join("\n");
  const sig=hex(await hmac(await signingKey(env.B2_SECRET,day,region),stringToSign));
  return endpoint.origin+path+"?"+canonicalQuery+"&X-Amz-Signature="+sig;
}
function validKey(key) {
  if(typeof key!=="string"||!key||key.length>900||key.startsWith("/")||key.split("/").some(p=>p===".."||p===".")) return false;
  return !/[\x00-\x1f\\]/.test(key);
}
function safeRemoteUrl(value) {
  let u;
  try { u=new URL(value); } catch { throw new Error("Enter a valid direct file URL."); }
  if(!["http:","https:"].includes(u.protocol)||u.username||u.password) throw new Error("Only public HTTP or HTTPS URLs are supported.");
  const host=u.hostname.toLowerCase();
  if(host==="localhost"||host.endsWith(".localhost")||host.endsWith(".local")||host==="metadata.google.internal"||/^127\.|^10\.|^192\.168\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\./.test(host)||host==="::1"||host.startsWith("fc")||host.startsWith("fd")||host.startsWith("fe80:")) throw new Error("Private and local network addresses are blocked.");
  return u;
}
async function remoteFetch(url) {
  let current=url;
  for(let i=0;i<6;i++) {
    safeRemoteUrl(current.href);
    const r=await fetch(current.href,{method:"GET",redirect:"manual",headers:{"User-Agent":"Ludden-Private-File-Uploader/1.0","Accept":"*/*"}});
    if([301,302,303,307,308].includes(r.status)) {
      const loc=r.headers.get("Location"); if(!loc) throw new Error("Source returned an invalid redirect.");
      current=new URL(loc,current); continue;
    }
    if(!r.ok) throw new Error("Source download failed (HTTP "+r.status+").");
    const length=Number(r.headers.get("Content-Length"));
    if(!Number.isFinite(length)||length<=0) throw new Error("The source must provide a known Content-Length for safe remote transfer.");
    if(length>MAX_REMOTE_BYTES) throw new Error("Remote files are limited to 5 GB per upload.");
    if(!r.body) throw new Error("The source did not return a downloadable file.");
    return {response:r,size:length,url:current};
  }
  throw new Error("Too many redirects.");
}
async function handle(request,env) {
  const url=new URL(request.url), path=url.pathname;
  if(request.method==="OPTIONS") return new Response(null,{status:204});
  if(path==="/api/cors"&&request.method==="GET") {
    await verifyGoogle(request,env);
    const corsUrl=await presign(env,"GET","",900,{"cors":""});
    const r=await fetch(corsUrl);
    const xml=await r.text();
    if(!r.ok) throw new Error("Could not read bucket CORS configuration ("+r.status+"): "+xml.slice(0,500));
    return json({corsXml:xml});
  }
  if(path==="/api/cors"&&request.method==="POST") {
    await verifyGoogle(request,env);
    const corsXml='<?xml version="1.0" encoding="UTF-8"?>' +
      '<CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
      '<CORSRule>' +
      '<AllowedOrigin>https://ludden.uk</AllowedOrigin>' +
      '<AllowedMethod>PUT</AllowedMethod><AllowedMethod>GET</AllowedMethod><AllowedMethod>HEAD</AllowedMethod>' +
      '<AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>3600</MaxAgeSeconds>' +
      '</CORSRule></CORSConfiguration>';
    const corsUrl=await presign(env,"PUT","",900,{"cors":""});
    const r=await fetch(corsUrl,{method:"PUT",headers:{"Content-Type":"application/xml"},body:corsXml});
    const result=await r.text();
    if(!r.ok) throw new Error("Could not update bucket CORS configuration ("+r.status+"): "+result.slice(0,500));
    return json({updated:true});
  }
  if(path==="/api/me") {
    const p=await verifyGoogle(request,env);
    return json({email:p.email});
  }
  if(path==="/api/presign"&&request.method==="GET") {
    await verifyGoogle(request,env);
    const key=url.searchParams.get("key")||"",type=url.searchParams.get("type")||"application/octet-stream";
    if(!validKey(key)) return json({error:"Invalid destination filename or folder."},400);
    return json({url:await presign(env,"PUT",key,900),key,type});
  }
  if(path==="/api/list"&&request.method==="GET") {
    await verifyGoogle(request,env);
    let prefix=url.searchParams.get("prefix")||"";
    if(prefix&&!prefix.endsWith("/")) prefix+="/";
    if(prefix&&!validKey(prefix.replace(/\/$/,""))) return json({error:"Invalid folder."},400);
    const listUrl=await presign(env,"GET","",900,{"list-type":"2","delimiter":"/","prefix":prefix});
    const r=await fetch(listUrl);
    if(!r.ok) throw new Error("Could not list the B2 bucket ("+r.status+").");
    const xml=await r.text(), files=[], folders=[];
    for(const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const block=m[1], key=xmlDecode((block.match(/<Key>([\s\S]*?)<\/Key>/)||[])[1]||"");
      const size=Number((block.match(/<Size>(\d+)<\/Size>/)||[])[1]||0);
      const lastModified=xmlDecode((block.match(/<LastModified>([\s\S]*?)<\/LastModified>/)||[])[1]||"");
      if(key) files.push({key,size,lastModified});
    }
    for(const m of xml.matchAll(/<CommonPrefixes>\s*<Prefix>([\s\S]*?)<\/Prefix>\s*<\/CommonPrefixes>/g)) {
      const full=xmlDecode(m[1]); const name=full.slice(prefix.length).replace(/\/$/,""); if(name) folders.push(name);
    }
    return json({files,folders});
  }
  if(path==="/api/download"&&request.method==="GET") {
    await verifyGoogle(request,env);
    const key=url.searchParams.get("key")||"";
    if(!validKey(key)) return json({error:"Invalid file key."},400);
    return json({url:await presign(env,"GET",key,300,{"response-content-disposition":"attachment"})});
  }
  if(path==="/api/delete"&&request.method==="DELETE") {
    await verifyGoogle(request,env);
    const key=url.searchParams.get("key")||"";
    if(!validKey(key)) return json({error:"Invalid file key."},400);
    const delUrl=await presign(env,"DELETE",key,900);
    const r=await fetch(delUrl,{method:"DELETE"});
    if(!r.ok) throw new Error("Delete failed ("+r.status+").");
    return json({deleted:key});
  }
  if(path==="/api/remote"&&request.method==="POST") {
    await verifyGoogle(request,env);
    const body=await request.json(), sourceUrl=safeRemoteUrl(body.url||"");
    const result=await remoteFetch(sourceUrl);
    let key=body.key||"remote-file";
    if(!validKey(key)) return json({error:"Invalid destination filename or folder."},400);
    const contentType=result.response.headers.get("Content-Type")||"application/octet-stream";
    const putUrl=await presign(env,"PUT",key,3600);
    const headers={"Content-Type":contentType,"Content-Length":String(result.size)};
    const put=await fetch(putUrl,{method:"PUT",headers,body:result.response.body});
    if(!put.ok) throw new Error("Transfer to Backblaze failed ("+put.status+").");
    return json({key,size:result.size,contentType,source:result.url.href});
  }
  return json({error:"Not found."},404);
}
export default {
  async fetch(request,env) {
    const headers=cors(request,env);
    try {
      const origin=request.headers.get("Origin")||"";
      if(origin&&origin!=="https://ludden.uk"&&origin!=="https://www.ludden.uk") return json({error:"Origin not allowed."},403);
      const response=await handle(request,env);
      const merged=new Headers(response.headers); for(const [k,v] of Object.entries(headers)) merged.set(k,v);
      return new Response(response.body,{status:response.status,statusText:response.statusText,headers:merged});
    } catch(e) {
      const response=json({error:e.message||"Request failed."},400);
      const merged=new Headers(response.headers); for(const [k,v] of Object.entries(headers)) merged.set(k,v);
      return new Response(response.body,{status:response.status,headers:merged});
    }
  }
};