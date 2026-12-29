import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createServer} from 'node:http';
import {ApiAgent} from '../src/bridge/api-agent.js';
import {imageGenerator} from '../src/bridge/image-generation.js';
import {encodePng} from '../src/components/png.js';
import {startServer} from '../src/server.js';
import {launchBrowser} from './helpers/browser.js';

const bytes=encodePng(180,120,(x,y)=>[x,100+y,220,255]);
const response=()=>Response.json({data:[{b64_json:bytes.toString('base64')}]});
const config={source:'api',base:'https://art.invalid/v1/images/generations/',key:'private-image-key',model:'a/paint'};
const prompt='清晨的山谷插画';
const generate={action:'generate-image',prompt,image_generation:config,target:'dsh'};
const instruction={action:'propose',instruction:'制作插画',base:'https://text.invalid/v1',key:'private-chat-key',model:'edit',
  scope:{kind:'slide',slide_id:'s'},image_generation:config};
const art=[{op:'generate_image',id:'art1',prompt},
  {op:'add_element',slide_id:'s',element:{id:'picture',type:'image',src:'art1',x:40,y:20,w:300,h:200}}];
const proposal=ops=>Response.json({choices:[{message:{content:JSON.stringify({summary:'illustrate',ops})}}]});
async function setup(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'zuvo-art-'));
  const studio=await startServer({home,port:0,writeInfo:false});
  t.after(async()=>{await studio.close();fs.rmSync(home,{recursive:true,force:true,maxRetries:4});});
  const project=studio.store.create({id:'demo',title:'Private slide title'});
  project.apply({actor:{kind:'human',id:'studio'},ops:[{op:'add_slide',slide_id:'s',title:'Confidential'}]});
  return {project,studio};
}
function checkFiles(project) {
  for (const f of fs.readdirSync(project.dir,{recursive:true})) {
    const file=path.join(project.dir,f);
    if (fs.statSync(file).isFile()) assert.doesNotMatch(fs.readFileSync(file,'utf8'),/private-(image|chat)-key/);
  }
}

test('API chat plans with authorized generated IDs, reuses images on revision-safe retry and waits for approval',async t=>{
  const {project}=await setup(t);
  let chat=0,images=0;
  const agent=new ApiAgent(async(url,options)=>{
    const body=JSON.parse(options.body);
    if (url.host==='text.invalid') {
      assert.equal(options.headers.authorization,'Bearer '+instruction.key);
      assert.doesNotMatch(options.body,/private-image-key|art.invalid/);
      assert.match(options.body,/generate_image/);
      chat++;
      return proposal(chat===1?[...art,{op:'invalid'}]:art);
    }
    images++;
    assert.equal(chat,2,'a rejected placement must not trigger a paid image');
    assert.equal(url.href,'https://art.invalid/v1/images/generations');
    assert.deepEqual(body,{model:'a/paint',prompt,n:1});
    assert.equal(options.headers.authorization,'Bearer '+config.key);
    assert.equal(options.redirect,'error');
    return response();
  });
  const result=await agent.handle(project,{...instruction,revision:project.deck.revision});
  assert.equal(chat,2);assert.equal(images,1);
  assert.equal(project.deck.slides[0].elements.length,0);
  assert.equal(result.ops.length,1);
  assert.match(result.ops[0].element.src,/^assets\/illustration-\w+\.png$/);
  assert.doesNotMatch(JSON.stringify(result),/private-|b64_json|art.invalid/);
  await agent.handle(project,{action:'apply',id:result.id});
  const src=project.deck.slides[0].elements[0].src;
  assert.deepEqual(fs.readFileSync(project.resolveAsset(src)),bytes);
  const provenance=JSON.parse(fs.readFileSync(path.join(project.assetsDir,'provenance.jsonl'),'utf8'));
  assert.deepEqual([provenance.kind,provenance.tool,provenance.prompt],['generated',config.model,prompt]);
  checkFiles(project);
});

test('a single API proposal may request more than ten illustrations before review',async t=>{
  const {project}=await setup(t);
  const prompts=[];
  const ops=Array.from({length:12},(_,i)=>{
    const id='art'+i;
    return [{op:'generate_image',id,prompt:'插画 '+i},
      {op:'add_element',slide_id:'s',element:{type:'image',id:'img'+i,src:id,x:i*90,y:10,w:80,h:60}}];
  }).flat();
  const agent=new ApiAgent(async(url,options)=>{
    if(url.host==='text.invalid')return proposal(ops);
    prompts.push(JSON.parse(options.body).prompt);
    return response();
  });
  const result=await agent.handle(project,{...instruction,revision:project.deck.revision});
  assert.equal(new Set(prompts).size,12);
  assert.equal(result.ops.length,12);
  assert.equal(project.deck.slides[0].elements.length,0);
});

test('no charge when disabled, local-only, or called across origins',async t=>{
  const {project,studio}=await setup(t);
  const agent=new ApiAgent(async url=>{
    assert.equal(url.host,'text.invalid');
    return proposal(art);
  });
  for(const extra of [{image_generation:null},{animation_brief:{media:'local'}},{instruction:'不要生图'},{instruction:'纯文字'}])
    await assert.rejects(agent.handle(project,{...instruction,revision:project.deck.revision,...extra}),/授权/);
  await assert.rejects(agent.handle(project,{...generate,image_generation:{source:'codex'}}),/Codex/);
  for(const extra of [{base:'http://external.invalid'}, {key:'secret\nbad'}, {base:'https://test.invalid?k=1'}, {model:config.key}])
    await assert.rejects(agent.handle(project,{...generate,image_generation:{...config,...extra}}));
  for(const sub of ['api-agent','jobs']){
    const res=await fetch(studio.info.url+'/api/projects/demo/'+sub,{method:'POST',
      headers:{origin:'https://bad.invalid','x-zppt-token':studio.info.token,'x-zppt-client':'studio'},
      body:JSON.stringify({...generate,instruction:'art',slide_id:'s'})});
    assert.equal(res.status,403);
  }
  assert.equal(project.jobs.length,0);
  assert.ok(!fs.existsSync(path.join(project.assetsDir,'provenance.jsonl')));
});

test('unauthenticated download, broken images, cancellation and provider errors never leak keys',async t=>{
  const {project}=await setup(t);
  let hits=0;
  const run=imageGenerator(project,config,'api',new AbortController().signal,async(url,opts)=>{
    hits++;
    if(opts.method==='POST')return Response.json({data:[{url:'/signed.png?expires=123'}]});
    assert.equal(opts.headers.authorization,undefined);
    assert.equal(opts.redirect,'error');
    return new Response(bytes);
  });
  const [a,b]=await Promise.all([run.render(prompt),run.render(prompt)]);
  assert.equal(a.src,b.src);
  assert.equal(hits,2);
  let retries=0;
  const failing=new ApiAgent(async url=>{
    if (url.host==='text.invalid') return proposal(art);
    retries++;
    return new Response(config.key,{status:429});
  });
  await assert.rejects(failing.handle(project,{...instruction,revision:project.deck.revision}),/请求受限/);
  assert.equal(retries,1);
  for(const r of [new Response(config.key,{status:401}),responseWithKey(),
    Response.json({data:[{url:'http://127.0.0.1/'}]}),Response.json({data:[{url:'https://[::1]/'}]}),
    Response.json({data:[{b64_json:Buffer.from('<svg/>').toString('base64')}]}),Response.json({data:[]})]){
    const mock=new ApiAgent(async()=>r);
    await assert.rejects(mock.handle(project,generate),e=>e.code==='INVALID'&&!e.message.includes(config.key));
  }
  function responseWithKey(){return Response.json({data:[{b64_json:config.key}]});}
  const abort=new AbortController();
  const delayed=new ApiAgent(async()=>{abort.abort();return response();});
  await assert.rejects(delayed.handle(project,generate,abort.signal),/取消/);
  assert.equal(fs.readFileSync(path.join(project.assetsDir,'provenance.jsonl'),'utf8').trim().split('\n').length,1);
  checkFiles(project);
});

test('Studio separates image and chat keys, switches providers, previews, inserts and forgets on reload', {timeout:50000},async t=>{
  const browser=await launchBrowser();
  if(!browser)return t.skip('Chromium unavailable');
  const {project,studio}=await setup(t);
  const calls=[],p=browser.page;
  const server=createServer(async(req,res)=>{
    let raw='';
    for await(const chunk of req)raw+=chunk;
    const body=raw?JSON.parse(raw):null;
    calls.push({path:req.url,key:req.headers.authorization,body});
    res.setHeader('content-type','application/json');
    if(req.method==='GET')return res.end(JSON.stringify({data:[{id:'art-1'},{id:'art-2'}]}));
    if(req.url==='/text/chat/completions')return res.end(await proposal(body.messages[1].content.startsWith('Connection test')?[]:art).text());
    res.end(await response().text());
  });
  t.after(async()=>{await browser.close();server.close();});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const field=(id,value,event='input')=>p.eval(`(()=>{const el=document.getElementById(${JSON.stringify(id)});el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('${event}'));})()`);
  const click=async sel=>{await p.waitFor(`document.querySelector(${JSON.stringify(sel)})?.offsetWidth`);await p.clickSel(sel);};
  await p.goto(studio.info.url+'/studio/style.css');
  await p.eval("localStorage.setItem('zppt.guide.seen','1');localStorage.setItem('zppt.tour.offered','1')");
  await p.goto(studio.info.url+'/?project=demo');
  await click('#imageSettings');
  assert.ok(await p.eval("document.querySelector('#imageSource option[value=codex]')?.disabled"));
  await click('[data-close]');
  await click('[data-provider=dsh]');
  await click('#imageSettings');
  assert.deepEqual(await p.eval("Array.from(document.querySelectorAll('#imageMode option'),o=>o.value)"),['auto','manual']);
  await field('imageMode','manual','change');
  assert.equal(await p.eval("document.querySelector('#imageSource option[value=codex]')"),null);
  await field('apiBase',base+'/v1/images/generations/');
  await field('apiKey','old-image-key');
  await field('apiBase',base+'/v1');
  assert.equal(await p.eval("document.getElementById('apiKey').value"),'');
  await field('apiKey',config.key);
  await click('#refreshApiModels');
  await p.waitFor("document.querySelector('#apiModels').options.length===4");
  await field('apiModels','art-2','change');
  await click('#saveImage');
  await p.waitFor("document.querySelector('#imageChoice').textContent==='art-2'");
  assert.ok(await p.eval("document.querySelector('#imageSettings').title.includes('仅手动')"));
  assert.deepEqual(calls,[{path:'/v1/models',key:'Bearer '+config.key,body:null}]);
  await click('#makeImage');
  await field('imagePrompt',prompt);
  await click('#generateImage');
  await click('#insertGenerated');
  await p.waitFor("document.querySelector('#stage img[src*=illustration]')?.naturalWidth");
  assert.equal(calls.at(-1).path,'/v1/images/generations');
  assert.deepEqual(calls.at(-1).body,{model:'art-2',prompt,n:1});
  await p.waitFor("!document.querySelector('#sheet.on')");
  await p.press('z',{with:['Control']});
  await p.waitFor("!document.querySelector('#stage img[src*=illustration]')");
  await click('[data-provider=api]');
  await p.waitFor("document.querySelector('#makeImage').hidden");
  await click('#imageSettings');
  await field('apiModel','manual-paint');
  await click('#saveImage');
  await p.waitFor("document.querySelector('#imageChoice').textContent==='manual-paint'");
  await click('#configApi');
  assert.equal(await p.eval("document.querySelector('#apiKey').value"),'');
  await field('apiBase',base+'/text');
  await field('apiKey',instruction.key);
  await field('apiModel','text-1');
  await click('#testApi');
  await p.waitFor("document.querySelector('#forgetApi')?.offsetWidth");
  await field('composerInput',instruction.instruction);
  await click('#composerSend');
  await click('#approveApi');
  await p.waitFor("document.querySelector('#stage img[src*=illustration]')?.naturalWidth");
  assert.equal(calls.at(-1).body.model,'manual-paint');
  for(const call of calls){
    assert.equal(call.key,'Bearer '+(call.path.startsWith('/text/')?instruction.key:config.key));
    assert.doesNotMatch(JSON.stringify(call.body),/private-(image|chat)-key/);
  }
  assert.equal(await p.eval("JSON.stringify([localStorage,sessionStorage]).includes('private-')"),false);
  const count=calls.length;
  await click('#newDeck');
  await p.waitFor("!!document.querySelector('#npAgent')");
  assert.equal(await p.eval("document.querySelector('#npAgent').value"),'api');
  await field('npId','fresh');
  await click('#npGo');
  await p.waitFor("location.search==='?project=fresh' && document.querySelector('#forgetApi')?.offsetWidth && document.querySelector('#imageSettings')?.offsetWidth");
  assert.equal(await p.eval("document.querySelector('#imageChoice').textContent"),'manual-paint');
  assert.equal(calls.length,count,'no connection tests or images on new deck');
  await click('#imageSettings');
  assert.equal(await p.eval("document.querySelector('#apiKey').value"),'');
  await field('apiBase',base+'/other');
  assert.ok(await p.eval("document.querySelector('#apiKey').required && document.querySelector('#refreshApiModels').disabled"));
  await click('#sheet.on [data-close]');
  await click('#forgetApi');
  await p.waitFor("!document.querySelector('#forgetApi')");
  await click('#imageSettings');await click('#disableImages');
  await p.waitFor("document.querySelector('#makeImage').hidden");
  await click('[data-provider=dsh]');
  await p.waitFor("document.querySelector('#imageChoice').textContent==='art-2'");
  await click('[data-provider=api]');
  await p.waitFor("document.querySelector('#makeImage').hidden && !!document.querySelector('#configApi.cx-primary')");
  assert.equal(calls.length,count);
  checkFiles(studio.store.get('fresh'));
  await p.goto(studio.info.url+'/?project=demo');
  await click('[data-provider=dsh]');
  await p.waitFor("document.querySelector('#imageSettings')?.offsetWidth");
  assert.ok(await p.eval("document.querySelector('#makeImage').hidden"));
  assert.deepEqual(p.errors,[]);
  checkFiles(project);
});
