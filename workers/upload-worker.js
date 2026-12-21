// Worker version: 011 — increment this on every deployment.
const WORKER_VERSION = "upload-worker-011";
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
    const rawLength=r.headers.get("Content-Length");
    const length=rawLength===null?null:Number(rawLength);
    if(length!==null&&(!Number.isFinite(length)||length<=0)) throw new Error("The source returned an invalid Content-Length.");
    if(length!==null&&length>MAX_REMOTE_BYTES) throw new Error("Remote files are limited to 5 GB per upload.");
    if(!r.body) throw new Error("The source did not return a downloadable file.");
    return {response:r,size:length,url:current};
  }
  throw new Error("Too many redirects.");
}

async function uploadRemoteMultipart(env,key,response,expectedSize,contentType) {
  const PART_SIZE=16*1024*1024;
  const initUrl=await presign(env,"POST",key,3600,{uploads:""});
  const init=await fetch(initUrl,{method:"POST",headers:{"Content-Type":contentType}});
  const initText=await init.text();
  if(!init.ok) throw new Error("Backblaze could not start multipart upload ("+init.status+"): "+initText.slice(0,700));
  const uploadId=xmlDecode((initText.match(/<UploadId>([\s\S]*?)<\/UploadId>/)||[])[1]||"");
  if(!uploadId) throw new Error("Backblaze did not return a multipart upload ID.");
  const reader=response.body.getReader();
  const parts=[];
  let pending=null,pendingOffset=0,total=0,partNumber=1,done=false;
  try {
    while(!done) {
      const chunks=[];
      let filled=0;
      while(filled<PART_SIZE&&!done) {
        if(!pending||pendingOffset>=pending.length) {
          const next=await reader.read();
          if(next.done) { done=true; break; }
          pending=next.value;
          pendingOffset=0;
        }
        const take=Math.min(PART_SIZE-filled,pending.length-pendingOffset);
        chunks.push(pending.subarray(pendingOffset,pendingOffset+take));
        filled+=take;
        pendingOffset+=take;
      }
      if(!filled) break;
      total+=filled;
      if(total>MAX_REMOTE_BYTES) throw new Error("Remote files are limited to 5 GB per upload.");
      if(partNumber>10000) throw new Error("The remote file requires too many multipart parts.");
      const part=new Uint8Array(filled);
      let offset=0;
      for(const chunk of chunks) { part.set(chunk,offset); offset+=chunk.length; }
      const partUrl=await presign(env,"PUT",key,3600,{partNumber:String(partNumber),uploadId});
      const partResponse=await fetch(partUrl,{method:"PUT",headers:{"Content-Length":String(filled)},body:part});
      const partError=partResponse.ok?"":await partResponse.text();
      if(!partResponse.ok) throw new Error("Backblaze rejected multipart part "+partNumber+" ("+partResponse.status+"): "+partError.slice(0,500));
      const etag=partResponse.headers.get("ETag");
      if(!etag) throw new Error("Backblaze did not return an ETag for multipart part "+partNumber+".");
      parts.push({partNumber,etag});
      partNumber++;
    }
    if(expectedSize!==null&&total!==expectedSize) throw new Error("The source sent "+total+" bytes but advertised "+expectedSize+".");
    if(!total) throw new Error("The source returned an empty file.");
    const xml='<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
      +parts.map(p=>'<Part><PartNumber>'+p.partNumber+'</PartNumber><ETag>'+p.etag.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")+'</ETag></Part>').join("")
      +'</CompleteMultipartUpload>';
    const completeUrl=await presign(env,"POST",key,3600,{uploadId});
    const complete=await fetch(completeUrl,{method:"POST",headers:{"Content-Type":"application/xml"},body:xml});
    const completeText=await complete.text();
    if(!complete.ok||/<Error[ >]/i.test(completeText)) throw new Error("Backblaze could not complete the multipart upload ("+complete.status+"): "+completeText.slice(0,700));
    return {parts:parts.length,size:total};
  } catch(error) {
    try {
      const abortUrl=await presign(env,"DELETE",key,900,{uploadId});
      await fetch(abortUrl,{method:"DELETE"});
    } catch {}
    throw error;
  }
}
async function handle(request,env) {
  const url=new URL(request.url), path=url.pathname;
  if(request.method==="OPTIONS") return new Response(null,{status:204});
  if(path==="/api/cors"&&(request.method==="GET"||request.method==="POST")) {
    await verifyGoogle(request,env);
    const basic=btoa(env.B2_KEY_ID+":"+env.B2_SECRET);
    const authResponse=await fetch("https://api.backblazeb2.com/b2api/v4/b2_authorize_account",{headers:{Authorization:"Basic "+basic}});
    const authText=await authResponse.text();
    if(!authResponse.ok) throw new Error("Backblaze Native API authorization failed ("+authResponse.status+"): "+authText.slice(0,500));
    const auth=JSON.parse(authText);
    const apiUrl=auth.apiInfo&&auth.apiInfo.storageApi&&auth.apiInfo.storageApi.apiUrl;
    if(!apiUrl) throw new Error("Backblaze did not return a Native API URL.");
    const listResponse=await fetch(apiUrl+"/b2api/v4/b2_list_buckets",{method:"POST",headers:{Authorization:auth.authorizationToken,"Content-Type":"application/json"},body:JSON.stringify({accountId:auth.accountId,bucketId:"76301437600180c1ab280218"})});
    const listText=await listResponse.text();
    if(!listResponse.ok) return json({workerVersion:WORKER_VERSION,error:"Could not read bucket settings ("+listResponse.status+").",backblazeError:JSON.parse(listText),authorizedCapabilities:(auth.apiInfo&&auth.apiInfo.storageApi&&auth.apiInfo.storageApi.allowed)||null,authorizationResponseKeys:Object.keys(auth),storageApiResponseKeys:Object.keys((auth.apiInfo&&auth.apiInfo.storageApi)||{})},listResponse.status===401?200:400);
    const bucket=(JSON.parse(listText).buckets||[])[0];
    if(!bucket) throw new Error("The configured Backblaze key cannot see the expected luddenuploads bucket.");
    const currentRules=Array.isArray(bucket.corsRules)?bucket.corsRules:[];
    if(request.method==="GET") return json({workerVersion:WORKER_VERSION,bucketName:bucket.bucketName,corsRules:currentRules,revision:bucket.revision});
    const uploadRule={
      corsRuleName:"luddenUploadPut",
      allowedOrigins:["https://ludden.uk"],
      allowedOperations:["s3_put"],
      allowedHeaders:["*"],
      exposeHeaders:["ETag"],
      maxAgeSeconds:3600
    };
    const nextRules=[...currentRules.filter(rule=>rule.corsRuleName!=="luddenUploadPut"),uploadRule];
    const updateResponse=await fetch(apiUrl+"/b2api/v4/b2_update_bucket",{method:"POST",headers:{Authorization:auth.authorizationToken,"Content-Type":"application/json"},body:JSON.stringify({accountId:auth.accountId,bucketId:bucket.bucketId,corsRules:nextRules,ifRevisionIs:bucket.revision})});
    const updateText=await updateResponse.text();
    if(!updateResponse.ok) throw new Error("Could not update bucket CORS rules ("+updateResponse.status+"): "+updateText.slice(0,700));
    return json({workerVersion:WORKER_VERSION,updated:true,bucketName:bucket.bucketName,corsRules:nextRules});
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
  if(path==="/api/folders"&&request.method==="GET") {
    await verifyGoogle(request,env);
    const folders=new Set(); let token="";
    for(let page=0;page<100;page++){
      const q={"list-type":"2","max-keys":"1000"}; if(token)q["continuation-token"]=token;
      const r=await fetch(await presign(env,"GET","",900,q)); if(!r.ok)throw new Error("Could not list folders ("+r.status+").");
      const xml=await r.text();
      for(const m of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)){const raw=xmlDecode(m[1]),isFolderMarker=raw.endsWith("/"),parts=raw.replace(/\/$/,"").split("/").filter(Boolean);for(let i=1;i<=parts.length;i++){if(i<parts.length||isFolderMarker)folders.add(parts.slice(0,i).join("/"));}}
      if(!/<IsTruncated>true<\/IsTruncated>/.test(xml))break;
      token=xmlDecode((xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/)||[])[1]||""); if(!token)break;
    }
    return json({folders:[...folders].sort((a,b)=>a.localeCompare(b))});
  }
  if(path==="/api/create-folder"&&request.method==="POST") {
    await verifyGoogle(request,env);
    const body=await request.json();
    let folder=String(body.folder||"").trim().replace(/^\/+|\/+$/g,"");
    if(!folder||!validKey(folder)||folder.split("/").some(p=>!p)) return json({error:"Enter a valid folder path."},400);
    const key=folder+"/";
    const putUrl=await presign(env,"PUT",key,900);
    const r=await fetch(putUrl,{method:"PUT",headers:{"Content-Type":"application/x-directory","Content-Length":"0"},body:new Uint8Array()});
    if(!r.ok) throw new Error("Could not create folder ("+r.status+"): "+(await r.text()).slice(0,500));
    return json({created:folder});
  }
  if(path==="/api/move"&&request.method==="POST") {
    await verifyGoogle(request,env);
    const body=await request.json();
    const sourceKey=String(body.sourceKey||"");
    const destinationKey=String(body.destinationKey||"");
    if(!validKey(sourceKey)||!validKey(destinationKey)||sourceKey.endsWith("/")||destinationKey.endsWith("/")||sourceKey===destinationKey) return json({error:"Invalid source or destination filename."},400);
    const basic=btoa(env.B2_KEY_ID+":"+env.B2_SECRET);
    const authResponse=await fetch("https://api.backblazeb2.com/b2api/v4/b2_authorize_account",{headers:{Authorization:"Basic "+basic}});
    const authText=await authResponse.text();
    if(!authResponse.ok) throw new Error("Backblaze authorization failed ("+authResponse.status+").");
    const auth=JSON.parse(authText), apiUrl=auth.apiInfo?.storageApi?.apiUrl;
    if(!apiUrl) throw new Error("Backblaze did not return a Native API URL.");
    const bucketId="76301437600180c1ab280218";
    const listResponse=await fetch(apiUrl+"/b2api/v4/b2_list_file_names",{method:"POST",headers:{Authorization:auth.authorizationToken,"Content-Type":"application/json"},body:JSON.stringify({bucketId,prefix:sourceKey,maxFileCount:10})});
    const listText=await listResponse.text();
    if(!listResponse.ok) throw new Error("Could not find the source file ("+listResponse.status+").");
    const source=(JSON.parse(listText).files||[]).find(f=>f.fileName===sourceKey&&f.action==="upload");
    if(!source) return json({error:"Source file not found."},404);
    const destinationCheck=await fetch(apiUrl+"/b2api/v4/b2_list_file_names",{method:"POST",headers:{Authorization:auth.authorizationToken,"Content-Type":"application/json"},body:JSON.stringify({bucketId,prefix:destinationKey,maxFileCount:10})});
    const destText=await destinationCheck.text();
    if(!destinationCheck.ok) throw new Error("Could not check destination ("+destinationCheck.status+").");
    if((JSON.parse(destText).files||[]).some(f=>f.fileName===destinationKey&&f.action==="upload")) return json({error:"A file with that name already exists. Choose another destination folder or rename the file first."},409);
    const copyResponse=await fetch(apiUrl+"/b2api/v4/b2_copy_file",{method:"POST",headers:{Authorization:auth.authorizationToken,"Content-Type":"application/json"},body:JSON.stringify({sourceFileId:source.fileId,fileName:destinationKey,metadataDirective:"COPY"})});
    const copyText=await copyResponse.text();
    if(!copyResponse.ok) throw new Error("Backblaze could not copy the file ("+copyResponse.status+"): "+copyText.slice(0,600));
    const copied=JSON.parse(copyText);
    const deleteResponse=await fetch(apiUrl+"/b2api/v4/b2_delete_file_version",{method:"POST",headers:{Authorization:auth.authorizationToken,"Content-Type":"application/json"},body:JSON.stringify({fileName:source.fileName,fileId:source.fileId})});
    const deleteText=await deleteResponse.text();
    if(!deleteResponse.ok) throw new Error("File was copied to the new location, but the original could not be deleted ("+deleteResponse.status+"). New copy: "+destinationKey+". "+deleteText.slice(0,400));
    return json({moved:true,sourceKey,destinationKey,size:source.contentLength||0,copyFileId:copied.fileId});
  }
  if(path==="/api/move-folder"&&request.method==="POST") {
    await verifyGoogle(request,env); const body=await request.json();
    const sourceFolder=String(body.sourceFolder||"").replace(/^\/+|\/+$/g,""), destinationFolder=String(body.destinationFolder||"").replace(/^\/+|\/+$/g,"");
    if(!validKey(sourceFolder)||!validKey(destinationFolder)||sourceFolder===destinationFolder||destinationFolder.startsWith(sourceFolder+"/"))return json({error:"Invalid source or destination folder."},400);
    const sp=sourceFolder+"/",dp=destinationFolder+"/",basic=btoa(env.B2_KEY_ID+":"+env.B2_SECRET);
    const ar=await fetch("https://api.backblazeb2.com/b2api/v4/b2_authorize_account",{headers:{Authorization:"Basic "+basic}}),at=await ar.text();
    if(!ar.ok)throw new Error("Backblaze authorization failed ("+ar.status+").");const auth=JSON.parse(at),apiUrl=auth.apiInfo?.storageApi?.apiUrl;if(!apiUrl)throw new Error("Backblaze did not return a Native API URL.");
    const bucketId="76301437600180c1ab280218";
    const check=await fetch(apiUrl+"/b2api/v4/b2_list_file_names",{method:"POST",headers:{Authorization:auth.authorizationToken,"Content-Type":"application/json"},body:JSON.stringify({bucketId,prefix:dp,maxFileCount:1})});
    const ct=await check.text();if(!check.ok)throw new Error("Could not check destination folder ("+check.status+").");
    if((JSON.parse(ct).files||[]).some(x=>x.action==="upload"))return json({error:"That destination folder already contains a folder with this name."},409);
    let startFileName=null,moved=0,page=0;
    do{
      const payload={bucketId,prefix:sp,maxFileCount:1000};if(startFileName)payload.startFileName=startFileName;
      const lr=await fetch(apiUrl+"/b2api/v4/b2_list_file_names",{method:"POST",headers:{Authorization:auth.authorizationToken,"Content-Type":"application/json"},body:JSON.stringify(payload)});
      const lt=await lr.text();if(!lr.ok)throw new Error("Could not list folder contents ("+lr.status+").");const data=JSON.parse(lt);
      for(const file of data.files||[]){if(file.action!=="upload")continue;const target=dp+file.fileName.slice(sp.length);
        const cr=await fetch(apiUrl+"/b2api/v4/b2_copy_file",{method:"POST",headers:{Authorization:auth.authorizationToken,"Content-Type":"application/json"},body:JSON.stringify({sourceFileId:file.fileId,fileName:target,metadataDirective:"COPY"})});
        const ctext=await cr.text();if(!cr.ok)throw new Error("Folder move copied "+moved+" items before a copy failed ("+cr.status+"): "+ctext.slice(0,350));
        const dr=await fetch(apiUrl+"/b2api/v4/b2_delete_file_version",{method:"POST",headers:{Authorization:auth.authorizationToken,"Content-Type":"application/json"},body:JSON.stringify({fileName:file.fileName,fileId:file.fileId})});
        const dt=await dr.text();if(!dr.ok)throw new Error("Copied "+target+" but could not delete original; both copies may remain. "+dt.slice(0,350));moved++;
      }
      startFileName=data.nextFileName||null;if(++page>=1000)throw new Error("Folder contains too many pages to move in one request.");
    }while(startFileName);
    return json({moved:true,sourceFolder,destinationFolder,movedItems:moved});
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
    let multipart=false,parts=1,uploadedSize=result.size;
    if(result.size===null||result.size>64*1024*1024) {
      const uploaded=await uploadRemoteMultipart(env,key,result.response,result.size,contentType);
      multipart=true;
      parts=uploaded.parts;
      uploadedSize=uploaded.size;
    } else {
      const putUrl=await presign(env,"PUT",key,3600);
      const headers={"Content-Type":contentType,"Content-Length":String(result.size)};
      const put=await fetch(putUrl,{method:"PUT",headers,body:result.response.body});
      if(!put.ok) {
        const detail=(await put.text()).slice(0,700);
        throw new Error("Transfer to Backblaze failed ("+put.status+"): "+detail);
      }
    }
    return json({key,size:uploadedSize,contentType,source:result.url.href,multipart,parts});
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