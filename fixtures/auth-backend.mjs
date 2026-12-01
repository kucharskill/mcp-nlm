export const fixture = `
import { createInterface } from 'node:readline';
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
let ready = false;
let refreshCount = 0;
let operationCount = 0;
createInterface({input: process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if(m.method === 'notifications/initialized') { ready = true; return; }
 if(m.method === 'initialize') { send({jsonrpc:'2.0', id:m.id, result:{protocolVersion:m.params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'fixture',version:'1'}}}); return; }
 if(m.method === 'stats') { send({jsonrpc:'2.0',id:m.id,result:{refreshCount,operationCount}}); return; }
 if(m.method === 'crash') { process.exit(7); }
 if(m.method === 'tools/call' && m.params.name === 'refresh_auth') {
   refreshCount++;
   const profile = m.params.arguments?.profile;
   if(profile === 'timeout') return;
   if(profile === 'late') { setTimeout(() => send({jsonrpc:'2.0',id:m.id,result:{structuredContent:{status:'success'}}}),200); return; }
   if(profile === 'crash') process.exit(7);
   setTimeout(() => send({jsonrpc:'2.0',id:m.id,result:{content:[],structuredContent:{status:profile === 'fail' ? 'error' : 'success'}}}),30);
   return;
 }
 if(m.method === 'tools/call' && ['expired','ordinary-error','success-with-auth-text'].includes(m.params.name)) {
   operationCount++;
   const name = m.params.name;
   send({jsonrpc:'2.0',id:m.id,result:{content:[{type:'text',text:name === 'ordinary-error' ? 'Invalid notebook id' : 'Authentication expired. Run nlm login'}],isError:name !== 'success-with-auth-text',_meta:{operationCount,refreshCount}}});
   return;
 }
 if(!m.method) { send({jsonrpc:'2.0',method:'notifications/fixture',params:m}); return; }
 if(m.method === 'server-request') { send({jsonrpc:'2.0',id:'server-1',method:'sampling/createMessage',params:{sample:true}}); }
 const reply = () => send({jsonrpc:'2.0',id:m.id,result:{ready,pid:process.pid,method:m.method,params:m.params}});
 if(m.method === 'slow') setTimeout(reply, 180); else reply();
});
`;


