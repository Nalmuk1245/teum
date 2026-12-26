// A small local reverse proxy: only the engine process handles /api, only UI
// serves pages. Preserves the public Host/Origin for the existing auth/CSRF guard.
import http from "node:http";
const port=Number(process.env.TEUM_GATEWAY_PORT??3100);
const ui=Number(process.env.TEUM_UI_PORT??3101);
const engine=Number(process.env.TEUM_ENGINE_PORT??3102);
const server=http.createServer((req,res)=>{
  const isApi=(req.url??"").split("?")[0].startsWith("/api/");
  const upstream=http.request({hostname:"127.0.0.1",port:isApi?engine:ui,path:req.url,method:req.method,headers:req.headers},r=>{
    res.writeHead(r.statusCode??502,r.headers);r.pipe(res);
  });
  upstream.on("error",()=>{if(!res.headersSent)res.writeHead(502,{"content-type":"application/json"});res.end(JSON.stringify({error:isApi?"엔진 연결 실패":"UI 연결 실패"}));});
  req.on("aborted",()=>upstream.destroy());
  req.pipe(upstream);
});
server.listen(port,"127.0.0.1",()=>console.log(`Teum 2.0 gateway :${port}`));
// Keep existing health recovery hook active even when no browser is open.
const poke=()=>http.get({hostname:"127.0.0.1",port:engine,path:"/api/health",timeout:10000},r=>r.resume()).on("error",()=>{}).on("timeout",function(){this.destroy();});
setInterval(poke,60000).unref();poke();
