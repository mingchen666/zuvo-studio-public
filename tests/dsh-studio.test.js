import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { startServer } from '../src/server.js';
import { client } from '../src/client.js';
import { catalog, DSH, findHarness, harnessOptions } from '../src/bridge/dsh-acp.js';
import { launchBrowser } from './helpers/browser.js';
import { createServer } from 'node:http';
import { encodePng } from '../src/components/png.js';
import { exportPptx } from '../src/export/pptx.js';

const modelId = name=>JSON.stringify(['deepseek-account',name]);
const one = modelId('deepseek-flash'), two = modelId('deepseek-v4-pro');
const apiKey = JSON.stringify(['deepseek-official','deepseek-v4-flash']);
function options(model=one,effort='low') {
  return [
    {id:'model',currentValue:model,options:[
      {group:'deepseek-account',options:[{value:one,name:'Model One'},{value:two,name:'Model Two'}]},
      {group:'deepseek-official',options:[{value:apiKey,name:'DeepSeek Flash'}]}]},
    {id:'reasoning_effort',currentValue:effort,options:['low','high'].map(value=>({value}))}
  ];
}
class Harness extends EventEmitter {
  constructor(){super();this.dialogs=[];this.history=[];this.cwd=process.cwd()}
  async init(){}
  async open(server,tools) {
    this.dialogs.push(server);this.sessionId='s'+this.dialogs.length;
    this.config=catalog(options());this.tools=tools;
    return this.config;
  }
  async request(method,params) {
    if(method==='session/close')return {};
    if(method==='session/new')return {sessionId:'preview',configOptions:options()};
    assert.equal(params.sessionId,'preview');
    assert.equal(method,'session/set_config_option');
    return {configOptions:options(params.value)};
  }
  async select(id,value){
    this.config=catalog(options(id==='model'?value:this.config.model,id==='reasoning_effort'?value:'low'));
    return this.config;
  }
  async prompt(text){
    this.history.push({model:this.config.model,effort:this.config.effort,text});
    return new Promise(resolve=>{this.done=stopReason=>resolve({stopReason})});
  }
  async call(name,args) {
    const server=this.dialogs.at(-1);
    const reply=await fetch(server.url,{method:'POST',headers:{authorization:server.headers[0].value,
      'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
    assert.equal(reply.status,200);
    return (await reply.json()).result;
  }
  async release(){this.sessionId=null}
  cancel(){this.cancelled=true;this.done?.('cancelled')}
  close(){this.closed=true}
}
async function create(t,options={}){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'zuvo-dsh-'));
  const harness=new Harness();
  const srv=await startServer({home,port:0,writeInfo:false,createDsh:async()=>harness,...options});
  t.after(async()=>{await srv.close();await fs.promises.rm(home,{recursive:true,force:true,maxRetries:4})});
  const c=client(srv.info);
  await c.create('test','设计');
  const text=(id,x)=>({op:'add_element',slide_id:'s',element:{type:'text',id,x,y:40,w:260,h:60,text:'设计'}});
  await c.apply('test',{actor:{kind:'human',id:'studio'},ops:[
    {op:'add_slide',slide_id:'s'},text('a',30),text('b',350)]});
  const api=(action,selection,origin=srv.info.url)=>fetch(srv.info.url+'/api/projects/test/dsh-session',{
    method:'POST',headers:{'x-zppt-token':srv.info.token,origin,'content-type':'application/json'},
    body:JSON.stringify({action,selection})});
  const queue=()=>c.createJob('test',{instruction:'edit',slide_id:'s',element_ids:['a'],routing:{mode:'manual',target_agent_id:DSH}});
  return {home,srv,c,harness,api,queue};
}
async function until(fn){
  for(let i=0;i<200;i++){if(await fn())return;await wait(20)}
  assert.fail('Timed out waiting for harness');
}

test('ACP catalog and process setup keep login with Harness and tools inside Studio',async t=>{
  const {home}=await create(t);
  assert.equal(await findHarness({ZUVO_DSH_EXE:'relative.exe'}),null);
  const state=catalog(options());
  assert.deepEqual(state.items.map(m=>m.provider),['deepseek-account','deepseek-account','deepseek-official']);
  assert.deepEqual(state.items[0].efforts,['low','high']);
  assert.deepEqual(state.items[1].efforts,[]);
  fs.writeFileSync(path.join(home,'.credentials.yaml'),'private-test-marker');
  const run=harnessOptions(path.join(home,'runtime'),{file:'demo',desktop:true,args:[]},{DSH_HOME:home});
  const patches=fs.readFileSync(run.args.at(-1),'utf8');
  assert.doesNotMatch(patches,/private-test-marker/);
  assert.ok(JSON.parse(patches).some(p=>p.id==='tool-pwsh'&&p.disabled));
  assert.equal(run.env.ELECTRON_RUN_AS_NODE,'1');
  for (const id of ['llm-deepseek','llm-pi-ai'])assert(JSON.parse(patches).some(p=>p.id===id&&p.disabled));
  for (const id of ['acp','agent-default-model'])assert.equal(JSON.parse(patches).find(p=>p.id===id).config.provider,'deepseek-account');
  assert.deepEqual(run.args.slice(0,-1),['--profile','acp','--patch']);
  assert.notEqual(run.env.DSH_HOME,home);
});

test('DSH uses project tools, validates selection, pins each turn and cancels active work',async t=>{
  const {srv,c,harness:h,api,queue}=await create(t);
  assert.equal((await api('connect',null,'http://example.invalid')).status,403);
  await api('connect');
  await until(async()=> (await c.snapshot('test')).dsh.phase==='ready');
  assert.equal(h.history.length,0);
  assert.equal((await fetch(h.dialogs[0].url,{method:'POST'})).status,403);
  assert.ok(!h.tools.some(t=>t.name==='zppt_create_project'));
  assert.equal((await h.call('zppt_get_deck',{})).isError,true);
  assert.equal((await api('select-model',{mode:'manual',model:'bad',effort:'high'})).status,400);
  await api('select-model',{mode:'manual',model:two,effort:'high'});
  const job=await queue();
  await until(()=>h.history.length===1);
  assert.equal(h.history[0].model,two);assert.equal(h.history[0].effort,'high');
  assert.ok(!h.history[0].text.includes(srv.info.token));
  assert.match(h.history[0].text, /独立内容页[\s\S]*不得用 AI 生成图代替实景[\s\S]*授权证据/);
  assert.equal((await api('disconnect')).status,409);
  await api('select-model',{mode:'default'});
  assert.equal(h.config.model,two);
  const apply=element_id=>h.call('zppt_apply_ops',{project:'test',job_id:job.id,
    ops:[{op:'update_element',element_id,props:{text:'updated'}}]});
  assert.equal((await h.call('zppt_get_deck',{project:'foreign'})).isError,true);
  assert.equal((await apply('b')).isError,true);
  assert.ok(!(await apply('a')).isError);
  assert.deepEqual((await c.snapshot('test')).deck.slides[0].elements.map(e=>e.text),['updated','设计']);
  await c.feedback('test',job.id,'Keep font');
  const report=await h.call('zppt_live_status',{project:'test',job_id:job.id});
  assert.match(JSON.stringify(report),/Keep font/);
  await c.cancelJob('test',job.id);
  await until(()=>h.cancelled);
  const second=await queue();
  await until(()=>h.history.length===2);
  assert.equal(h.history[1].model,one);assert.equal(h.history[1].effort,'low');
  assert.notEqual(h.dialogs[1].headers[0].value,h.dialogs[0].headers[0].value);
  assert.equal((await apply('a')).isError,true);
  const record=(await c.snapshot('test')).jobs.find(j=>j.id===job.id);
  assert.equal(record.dsh_model.configured.model,two);
  assert.equal(record.dsh_model.actual,null);
  await c.cancelJob('test',second.id);
  await until(async()=> (await c.snapshot('test')).dsh.phase==='ready');
  assert.equal((await api('disconnect')).status,200);
});

test('Harness account edits use a separate image endpoint only within a live authorized job',async t=>{
  const {srv,api,harness:h,c}=await create(t);
  const calls=[];
  const provider=createServer(async(req,res)=>{
    let body='';
    for await(const chunk of req)body+=chunk;
    calls.push([req.url,req.headers.authorization,JSON.parse(body)]);
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({data:[{b64_json:encodePng(40,25,()=>[40,20,100,255]).toString('base64')}]}));
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  t.after(()=>provider.close());
  await api('connect');
  const project=srv.store.get('test');
  await until(()=>project.dsh?.phase==='ready');
  const image_generation={source:'api',base:'http://127.0.0.1:'+provider.address().port+'/v1',key:'dsh-image-secret',model:'art'};
  const send=(config,brief)=>fetch(srv.info.url+'/api/projects/test/jobs',{method:'POST',
    headers:{origin:srv.info.url,'x-zppt-token':srv.info.token,'x-zppt-client':'studio'},
    body:JSON.stringify({instruction:'绘制插画',slide_id:'s',image_generation:config,animation_brief:brief,
      routing:{mode:'manual',target_agent_id:DSH}})});
  assert.equal((await send({source:'codex'})).status,400);
  const job=await (await send(image_generation)).json();
  await until(()=>h.history.length===1);
  assert.match(h.history[0].text,/"image_generation":\{"model":"art"\}/);
  assert.equal(h.history[0].model,one);
  assert.doesNotMatch(JSON.stringify([h.history,job,project.snapshot()]),/dsh-image-secret/);
  const args={prompt:'纸飞机插画'};
  const result=await h.call('zppt_generate_image',args);
  assert.equal(result.isError,false,JSON.stringify(result));
  assert.equal(JSON.parse(result.content[0].text).width,40);
  assert.equal((await h.call('zppt_generate_image',{prompt:'第二张'})).isError,false);
  await c.cancelJob('test',job.id);
  await until(()=>project.dsh.phase==='ready');
  const local=await (await send(image_generation,{theme:'本地',media:'local'})).json();
  await until(()=>h.history.length===2);
  assert.equal((await h.call('zppt_generate_image',args)).isError,true);
  assert.deepEqual(calls,[args.prompt,'第二张'].map(prompt=>['/v1/images/generations','Bearer dsh-image-secret',{model:'art',prompt,n:1}]));
  await c.cancelJob('test',local.id);
  for(const file of [project.jobsFile,project.eventsFile,path.join(project.assetsDir,'provenance.jsonl')])
    assert.doesNotMatch(fs.readFileSync(file,'utf8'),/dsh-image-secret/);
});

test('Studio reuses the DSH image connection across manual generations, new decks, PPTX import and a delayed first task',{timeout:60000},async t=>{
  const browser=await launchBrowser();
  if(!browser)return t.skip('Chromium unavailable');
  const sessions=[],calls=[];
  let gate;
  const {home,srv,c}=await create(t,{createDsh:async()=>{
    const rpc=new Harness();
    sessions.push(rpc);
    await gate;
    return rpc;
  }});
  const p=browser.page, key='private-image-key';
  const provider=createServer(async(req,res)=>{
    let raw='';
    for await(const chunk of req)raw+=chunk;
    calls.push([req.url,req.headers.authorization,JSON.parse(raw)]);
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({data:[{b64_json:encodePng(40,25,()=>[40,20,calls.length,255]).toString('base64')}]}));
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await browser.close();provider.close()});
  const click=async selector=>{
    await p.waitFor(`document.querySelector('${selector}')?.offsetWidth`);
    await p.clickSel(selector);
  };
  const fill=async(id,value)=>{
    await p.waitFor(`!!document.querySelector('#sheet.on #${id}')`);
    await p.eval(`(()=>{const el=document.getElementById('${id}');el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('input'));el.dispatchEvent(new Event('change'))})()`);
  };
  const check=async()=>{
    await p.waitFor("document.querySelector('[data-provider=dsh][aria-pressed=true][data-active=ready]') && document.querySelector('#imageSettings').offsetWidth");
    assert.equal(await p.eval("document.querySelector('#imageChoice').textContent"),'ink-1');
    assert.ok(await p.eval("document.querySelector('#imageSettings').title.includes('仅手动')"));
  };
  const generate=async prompt=>{
    await click('#makeImage');await fill('imagePrompt',prompt);await click('#generateImage');
    await click('#insertGenerated');
    await p.waitFor("document.querySelector('#stage img[src*=illustration]')?.naturalWidth");
    assert.deepEqual(calls.at(-1),['/v1/images/generations','Bearer '+key,{model:'ink-1',prompt,n:1}]);
  };
  const file=path.join(home,'imported.pptx');
  fs.writeFileSync(file,await exportPptx(srv.store.get('test').deck));
  await p.goto(srv.info.url+'/studio/style.css');
  await p.eval("localStorage.setItem('zppt.guide.seen','1');localStorage.setItem('zppt.tour.offered','1')");
  await p.goto(srv.info.url+'/?project=test');
  await click('[data-provider=dsh]');await click('[data-session=connect]');
  await p.waitFor("!!document.querySelector('[data-provider=dsh][data-active=ready]')");
  await click('#imageSettings');
  await fill('imageMode','manual');await fill('apiBase','http://127.0.0.1:'+provider.address().port+'/v1');
  await fill('apiKey',key);await fill('apiModel','ink-1');await click('#saveImage');
  await p.waitFor("document.querySelector('#imageChoice').textContent==='ink-1'");
  await generate('山');await generate('水');
  await click('#newDeck');await fill('npId','blank');await click('#npGo');
  await p.waitFor("location.search==='?project=blank'");await check();await generate('桥');
  await p.eval("localStorage.setItem('zuvo.agent.imported','codex')");
  await p.interceptFiles([file]);await click('#newDeck');await click('#npImport');await click('#impGo');
  await p.waitFor("!!document.querySelector('#impResult')");await click('#sheet.on [data-close]');
  assert.equal(await p.eval('location.search'),'?project=imported');
  await check();await generate('舟');
  assert.equal(calls.length,4);
  assert.ok(sessions.every(s=>s.history.length===0));
  await click('#imageSettings');
  assert.equal(await p.eval("document.querySelector('#apiKey').value"),'');
  await fill('imageMode','auto');await click('#saveImage');
  await p.waitFor("document.querySelector('#imageSettings').title.includes('按需生成')");
  let release;
  gate=new Promise(r=>{release=r});
  await click('#newDeck');await fill('npId','brief');await fill('npBrief','设计一页带插画的封面');await click('#npGo');
  await p.waitFor("location.search==='?project=brief' && !!document.querySelector('[data-provider=dsh][data-active=connecting]')");
  assert.equal(srv.store.get('brief').jobs.length,0);
  release();
  await until(()=>sessions.at(-1).history.length===1);
  const rpc=sessions.at(-1);
  assert.match(rpc.history[0].text,/"image_generation":\{"model":"ink-1"\}/);
  assert.doesNotMatch(rpc.history[0].text,/private-image-key/);
  assert.equal((await rpc.call('zppt_generate_image',{prompt:'云'})).isError,false);
  assert.equal(calls.length,5);
  await c.cancelJob('brief',srv.store.get('brief').jobs[0].id);
  await click('#imageSettings');await click('#disableImages');
  await click('#newDeck');await fill('npId','disabled');await click('#npGo');
  await p.waitFor("location.search==='?project=disabled' && document.querySelector('[data-provider=dsh][data-active=ready]')");
  assert.ok(await p.eval("document.querySelector('#makeImage').hidden"));
  assert.ok(!await p.eval("JSON.stringify([localStorage,sessionStorage]).includes('private-image-key')"));
  for(const rel of fs.readdirSync(path.join(home,'projects'),{recursive:true})){
    const f=path.join(home,'projects',rel);
    if(fs.statSync(f).isFile())assert.doesNotMatch(fs.readFileSync(f,'utf8'),/private-image-key/);
  }
  assert.deepEqual(p.errors,[]);
});

test('English and Chinese UI, agent selection, draft, slide contents and library search', {timeout:60000},async t=>{
  const {srv,c,harness}=await create(t);
  const b=await launchBrowser();
  if(!b)return t.skip('Chromium unavailable');
  try{
    const p=b.page;
    await p.goto(srv.info.url+'/studio/style.css');
    await p.eval("localStorage.setItem('zppt.guide.seen','1');localStorage.setItem('zppt.tour.offered','1')");
    const url=srv.info.url+'/?project=test';
    await p.goto(url);
    await p.waitFor("!!document.querySelector('[data-session=connect]')");
    await p.clickSel('[data-provider=dsh]');await p.clickSel('[data-session=connect]');
    await p.waitFor("document.querySelector('.cx-status.st-listening')");
    await p.clickSel('#codexModels summary');
    await p.waitFor("document.querySelector('#cxModel optgroup')?.label==='DeepSeek Account' && document.querySelector('#cxEffort:enabled')?.value==='low'");
    await p.eval("document.querySelector('#cxEffort').focus()");
    await p.press('ArrowDown');
    await p.waitFor("document.querySelector('#cxChoice').textContent.includes('high') && !document.querySelector('#cxRefresh').disabled");
    await p.clickSel('#codexModels summary');
    await p.clickSel('#composerInput');await p.type('设计');
    await p.clickSel('.top [data-lang-switch]');
    await p.waitFor("document.querySelector('#newDeck').innerText.trim()==='New presentation'");
    assert.equal(await p.eval("document.querySelector('#stage [data-id=a]').innerText"),'设计');
    assert.equal(await p.eval("document.querySelector('#composerInput').value"),'设计');
    await p.clickSel('[data-provider=codex]');
    await p.waitFor("document.querySelector('#routeStatus').innerText.includes('Codex')");
    await p.clickSel('[data-provider=dsh]');
    await p.waitFor("document.querySelector('.cx-status.st-listening')");
    await p.clickSel('[data-ins=library]');
    await p.waitFor("document.querySelectorAll('.lib-card').length>=41");
    await p.clickSel('.lib-search input');await p.type('Forest Trail');await p.press('Enter');
    await p.waitFor("document.querySelector('.lib-detail iframe')?.src.includes('study=t016')");
    await p.press('Escape');await p.press('Escape');
    await p.goto(url);
    await p.waitFor("document.documentElement.lang==='en' && !!document.querySelector('[data-provider=dsh][aria-pressed=true]')");
    // Reconnection changes the width of the status label next to the language
    // button. Wait until the live session and its translated label have settled.
    await p.waitFor("document.querySelector('#presence.ready span')?.textContent==='DeepSeek Harness Connected'");
    await p.clickSel('.top [data-lang-switch]');
    await p.waitFor("document.querySelector('#newDeck').innerText.trim()==='创建 PPT'");
    assert.equal((await c.snapshot('test')).deck.revision,1);
    assert.equal(harness.history.length,0);assert.deepEqual(p.errors,[]);
  }finally{await b.close()}
});

test('Harness uses only desktop billing even on a fresh thread or a model refresh',async t=>{
  const {c,harness:h,api,queue}=await create(t);
  const open=h.open.bind(h), request=h.request.bind(h);
  h.open=async(...args)=>{await open(...args);return h.config=catalog(options(apiKey))};
  h.request=async(method,args)=>method==='session/new'?{sessionId:'preview',configOptions:options(apiKey)}:request(method,args);
  await api('connect');
  const state=async()=>(await c.snapshot('test')).dsh;
  await until(async()=> (await state()).phase==='ready');
  for (const action of ['refresh-models','select-model']){
    const res=await api(action,action==='select-model'?{mode:'default'}:null);
    assert.equal(res.status,200);
    const {models}=await res.json();
    assert.equal(models.defaults.model,one);
    assert.deepEqual(models.items.map(v=>v.model),[one,two]);
  }
  assert.equal((await api('select-model',{mode:'manual',model:apiKey})).status,400);
  for(let i=1;i<=2;i++){
    const job=await queue();
    await until(()=>h.history.length===i);
    assert.equal(h.history.at(-1).model,one);
    await c.cancelJob('test',job.id);
    await until(async()=> (await state()).phase==='ready');
  }
  await api('disconnect');
  h.open=async(...args)=>{await open(...args);const opts=options(apiKey);opts[0].options.shift();return catalog(opts)};
  await api('connect');
  await until(async()=> (await state()).phase==='error');
  assert.equal((await state()).error,'account');
  assert.equal(h.history.length,2);
});

test('a nominal offline model, stale API selection or unconfirmed route never receives content',async t=>{
  const {c,harness:h,api,queue,srv}=await create(t);
  const job=await queue();
  const record=srv.store.get('test').jobs.find(j=>j.id===job.id);
  record.dsh_model.requested={mode:'manual',model:apiKey,effort:'low'};
  await api('connect');
  await until(async()=> (await c.snapshot('test')).dsh.error==='account');
  assert.equal(h.history.length,0);
  assert.equal((await c.snapshot('test')).jobs.find(j=>j.id===job.id).status,'failed');
  h.open=async()=>catalog([{id:'model',currentValue:one,options:[{group:'deepseek-account',options:[{value:one,name:'deepseek-flash'}]}]}]);
  await api('connect');
  await until(async()=> (await c.snapshot('test')).dsh.error==='account');
  h.open=async()=>catalog(options(apiKey));
  h.select=async()=>catalog(options(apiKey));
  await api('connect');
  await until(async()=> (await c.snapshot('test')).dsh.error==='account');
  assert.equal(h.history.length,0);
});

test('a Studio request waiting for Harness cannot be taken by an unrelated listener', async t=>{
  const {srv,c,harness:h,api}=await create(t);
  const project=srv.store.get('test');
  const job=project.createJob({instruction:'edit',slide_id:'s',routing:{mode:'manual',target_agent_id:DSH}},{studio:true});
  assert.ok(!project.claimNext(DSH,'other'));
  await api('connect');
  await until(()=>h.history.length===1);
  assert.equal(h.history[0].model,one);
  await c.cancelJob('test',job.id);
});

test('pitch follow-up uses the project setting, blocks premature completion and checks the current render',async t=>{
  const {api,c,harness:h}=await create(t);
  await c.apply('test',{actor:{kind:'human',id:'studio'},ops:[{op:'set_deck',props:{theme:{competition:true}}}]});
  await api('connect');
  await until(async()=> (await c.snapshot('test')).dsh.phase==='ready');
  const job=await c.createJob('test',{instruction:'继续追加内容',slide_id:'s',element_ids:['a'],routing:{mode:'manual',target_agent_id:DSH}});
  await until(()=>h.history.length===1);
  assert.match(h.history[0].text,/zppt_pitch_reference/);
  const edit=await h.call('zppt_apply_ops',{project:'test',job_id:job.id,
    ops:[{op:'update_element',element_id:'a',props:{text:'已复核'}}]});
  assert.ok(!edit.isError);
  const early=await h.call('zppt_update_job',{status:'completed'});
  assert(early.isError);
  assert.match(early.content[0].text,/zppt_render_slide/);
  await c.cancelJob('test',job.id);
});
