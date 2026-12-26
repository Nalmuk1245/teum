// Optional split deployment: stop the old single-process teum first.
// Gateway :3100, UI :3101, single trading/market engine :3102, all loopback.
// Never run two engine processes against one wallet/data directory.
const common={cwd:__dirname,autorestart:true,restart_delay:3000,min_uptime:"30s",max_restarts:10,time:true};
const next="node_modules/next/dist/bin/next";
module.exports={apps:[
  {...common,name:"teum-engine",script:next,args:"start -p 3102 -H 127.0.0.1",env:{NODE_ENV:"production",TEUM_ROLE:"engine"},max_memory_restart:"900M"},
  {...common,name:"teum-ui",script:next,args:"start -p 3101 -H 127.0.0.1",env:{NODE_ENV:"production",TEUM_ROLE:"ui"},max_memory_restart:"600M"},
  {...common,name:"teum-gateway",script:"scripts/gateway.mjs",env:{NODE_ENV:"production"},max_memory_restart:"150M"},
]};
