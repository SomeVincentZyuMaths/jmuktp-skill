'use strict';
// node tests/check.cjs [--browser]。浏览器测试拦截所有请求，使用虚构课程和文件。
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {parse,courseId,choose,jobsFor,matches,HOME,API,urlAllowed,safeName}=require('../scripts/core.cjs');
const {temporary,browser,driver,execute}=require('../scripts/jmuktp.cjs');
const {verify}=require('../scripts/archive.cjs');
const id='TESTCOURSE01',course='模拟课程';
const url=HOME+'/#/main/classDetail?courseid='+id+'&courserole=0';
const payload=Buffer.from('%PDF-1.5\nSAMPLE DATA\n%%EOF\n');
const makeFile=(no,name,allow='1')=>({id:'id'+no,title:name,courseid:id,task:{allowdown:allow},
  candownload:allow,attachment:[{name,fileid:'f'+no,orgin_size:String(payload.length),
  url:API+'/File/download/'+no+'/sign/NO_LIVE_CREDENTIAL',date:'2026-10-01'}]});
const sample={
  '互动课件':[makeFile(1,'总复习①.pdf'),makeFile(2,'总复习②.pdf'),makeFile(3,'总复习.pptx'),makeFile(4,'第1讲.pdf')],
  '资料':[makeFile(5,'仅预览.pdf','0'),makeFile(6,'资料.pdf')],
  '作业':[{id:'hw1',courseid:id,title:'练习（第1次）',publish_time:1700000000}]
};

function unit(){
  assert.equal(courseId(url),id);
  assert.equal(courseId(url.replace('courserole=0','courserole=1')),null);
  assert.equal(courseId(url.replace('kt.jmu.edu.cn','kt.jmu.edu.cn.example.invalid')),null);
  assert.equal(urlAllowed('https://example.invalid/File/download/1'),false);
  assert.throws(()=>safeName('NUL.txt'));
  assert.throws(()=>parse(['get','--course',course,'--out','tmp']));
  assert.throws(()=>parse(['get','--course',course,'--out','tmp','--all']));
  assert.throws(()=>parse(['get','--course',course,'--out','tmp','--section','资料','--name','x','--all']));
  const opts=parse(['pick','--course',course,'--out','tmp','--contains','总复习','--ext','.PDF']);
  const rows=jobsFor('互动课件',sample['互动课件'],id).filter(j=>matches(j,opts));
  assert.equal(rows.length,2);
  assert.deepEqual(choose(rows,'2，1,2').map(j=>j.name),['总复习②.pdf','总复习①.pdf']);
  assert.throws(()=>choose(rows,'1,0'));
  assert.deepEqual(choose(rows,''),[]);
  assert.ok(jobsFor('资料',sample['资料'],id)[0].issue);
  assert.throws(()=>jobsFor('资料',sample['资料'],'ANOTHER'));
  console.log('通过 · 学生课程域名、筛选、编号、权限和防误下载');
}

// 该函数在被路由拦截的本地虚构页面运行，不接触账号。
function mockSite(config){
  const {course,api,data,dual}=config;
  const page=document.querySelector('main');
  function portal(){
    page.innerHTML='<button>'+course+'</button>'+(dual?'<button>'+course+'</button>':'');
    [...page.children].forEach((b,i)=>b.onclick=()=>{
      window.clicked=i+1;
      location.hash='#/main/classDetail?courseid='+(dual&&!i?'WRONGCOURSE':'TESTCOURSE01')+'&courserole=0';
    });
  }
  const read=async(p,d)=>{await fetch(api+p+'?case='+encodeURIComponent(d));};
  function render(group){
    page.innerHTML='<h1>'+course+'</h1><nav></nav><article></article>';
    for(const item of Object.keys(data)){
      const b=document.createElement('button');
      b.className='el-tabs__item'+(item===group?' is-active':'');b.textContent=item;
      b.onclick=async()=>{if(item!==group){await read('/FutureV2/CourseMeans/getCourseContent',item);render(item);}};
      page.querySelector('nav').append(b);
    }
    for(const r of data[group]){
      const h=document.createElement('h6');h.className='info-title';h.textContent=r.title;
      if(group==='作业')h.onclick=async()=>{
        await read('/Futurev2/Homework/getHomework',r.id);
        page.innerHTML='<button class="topbar-back-link">作业</button><p>第1题<br>第4题</p>';
        page.querySelector('button').onclick=()=>render('作业');
      };
      page.querySelector('article').append(h);
    }
  }
  function route(){
    if(location.hash.startsWith('#/main/classDetail'))render('资料');
    else if(location.hash==='#/main')portal();
    else {page.innerHTML='<button>登录</button>';page.querySelector('button').onclick=()=>{location.hash='#/main';};}
  }
  addEventListener('hashchange',route);route();
}

async function smoke(tmp){
  let chromium;
  try{chromium=require('playwright-core').chromium;}catch{chromium=await driver(tmp);}
  const ctx=await browser(tmp,chromium,true);
  const out=path.join(tmp,'模拟归档'),log=[],requests=[];
  let dual=false;
  try {
    await ctx.setOffline(true);
    await ctx.route('**/*',async route=>{
      const req=route.request(),u=new URL(req.url());
      const headers={'access-control-allow-origin':HOME};
      if(u.origin===HOME && u.pathname==='/'){
        const config=JSON.stringify({course,api:API,data:sample,dual});
        return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><main></main><script>('+mockSite+')('+config+')</script>'});
      }
      if(u.origin!==API)return route.abort();
      if(u.pathname.endsWith('/getCourseContent')){
        const list=sample[u.searchParams.get('case')];
        return route.fulfill({headers,json:{data:{list,total:list.length,pageTotal:1}}});
      }
      if(u.pathname.endsWith('/getHomework'))return route.fulfill({headers,json:{data:{
        ...sample['作业'][0],description:'<p>第1题<br/>第4题</p>',endtime:1700003600,attachment:null
      }}});
      if(u.pathname.startsWith('/File/download/')){
        requests.push(u.pathname.split('/')[3]);
        return route.fulfill({headers:{'content-disposition':'attachment; filename="test.pdf"'},
          contentType:'application/pdf',body:payload});
      }
      return route.abort();
    });
    const run=async(args,select=async()=>'2')=>{
      const opt=parse(args);
      return execute(ctx,opt,tmp,msg=>{
        log.push(msg);
        if(msg.startsWith('未能唯一定位')&&dual) {
          ctx.pages()[0].getByText(course,{exact:true}).nth(1).click().catch(()=>{});
        }
      },select);
    };
    const filter=['--course',course,'--section','互动课件','--contains','总复习','--ext','pdf'];
    assert.equal(await run(['list',...filter]),0);
    assert.equal(requests.length,0);
    assert.ok(!log.some(s=>s.includes('NO_LIVE_CREDENTIAL')));
    dual=true;
    assert.equal(await run(['pick',...filter,'--out',out]),0);
    assert.equal(await ctx.pages()[0].evaluate(()=>window.clicked),2);
    dual=false;
    assert.deepEqual(requests,['2']);
    assert.deepEqual(await fs.readdir(path.join(out,'互动课件')),['总复习②.pdf']);
    const get=['get','--url',url,'--out',out,'--name','总复习②.pdf','--section','互动课件'];
    assert.equal(await run(get),0);
    assert.deepEqual(requests,['2']);
    assert.equal(await run(['get','--url',url,'--section','作业','--all','--out',out]),0);
    const md=await fs.readFile(path.join(out,'作业','练习（第1次）.md'),'utf8');
    assert.match(md,/第1题\s+第4题/);
    assert.equal(await run(['get','--course',course,'--section','资料','--all','--out',out]),2);
    assert.deepEqual(requests,['2','6']);
    assert.equal(await verify(out,()=>{}),0);
    const manifest=await fs.readFile(path.join(out,'jmuktp-清单.json'),'utf8');
    assert.ok(!manifest.includes('NO_LIVE_CREDENTIAL') && !manifest.includes(id));
    assert.equal(JSON.parse(manifest).items.length,3);
    sample['资料'].push({...makeFile(7,'习题.pdf'),title:'第一次课'},
      {...makeFile(8,'习题.pdf'),title:'第二次课'});
    const duplicate=['get','--course',course,'--section','资料','--name','习题.pdf','--out',out];
    await assert.rejects(()=>run(duplicate),/精确文件名匹配到多条/);
    assert.ok(log.some(s=>s.includes('第一次课')&&s.includes('保存为')));
    assert.deepEqual(requests,['2','6']);
    assert.equal(await run([...duplicate,'--title','第二次课']),0);
    assert.deepEqual(requests,['2','6','8']);
    assert.equal(await verify(out,()=>{}),0);
    console.log('通过 · 同名附件区分与按平台条目标题筛选');
    const changed=path.join(out,'互动课件','总复习②.pdf');
    await fs.writeFile(changed,'LOCAL EDIT');
    assert.equal(await run(get),2);
    assert.equal(await fs.readFile(changed,'utf8'),'LOCAL EDIT');
    assert.equal(await verify(out,()=>{}),1);
    console.log('通过 · 浏览器离线模拟登录、同名班级选择、编号下载、精确匹配、作业、拒绝预览、增量校验与冲突保留');
  } finally {await ctx.close();}
}
unit();
if(process.argv.includes('--browser'))temporary(smoke).catch(e=>{console.error(e);process.exitCode=1;});
