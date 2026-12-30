'use strict';
const {setTimeout:delay}=require('node:timers/promises');
const {HOME,API,Problem,check,courseId,jobsFor}=require('./core.cjs');

const TABS='.el-tabs__item:visible', TITLES='h6.info-title:visible';
const exact=s=>new RegExp('^\\s*'+s.replace(/[.*+?^&{}()|[\]\\]/g,'\\$&')+'\\s*$');
const label=(p,s)=>p.locator(TABS).filter({hasText:exact(s)});
const schoolMain=p=>p.url().startsWith(HOME+'/#/main');
const detail=p=>courseId(p.url());
const coursePage=(ctx,id)=>ctx.pages().find(p=>detail(p) && (!id||detail(p)===id));

async function openCourse(ctx,opt,log=console.log) {
  const home=ctx.pages()[0]||await ctx.newPage();
  await home.goto(HOME+'/',{waitUntil:'domcontentloaded',timeout:35000});
  log('请在独立 Chrome 窗口内完成学校认证和手机验证。无需把密码或验证码发到聊天。');
  if(!schoolMain(home)) await home.getByText('登录',{exact:true}).first().click({timeout:7000}).catch(()=>{});
  const deadline=Date.now()+600000;
  let portal;
  while(Date.now()<deadline && ctx.pages().length) {
    portal=ctx.pages().find(schoolMain);
    if(portal)break;
    await delay(400);
  }
  check(portal,'登录超时或窗口已关闭');
  let page=coursePage(ctx,opt.id);
  if (!page && opt.id) {
    // 只保留课程标识，丢弃传入链接上的无关字段，强制学生视图。
    const dest=HOME+'/#/main/classDetail?courseid='+encodeURIComponent(opt.id)
      +'&courserole=0&modulename=CourseContent&submodulename=2,8';
    await portal.goto(dest,{waitUntil:'domcontentloaded',timeout:30000});
    page=portal;
  } else if (!page) {
    const target=portal.getByText(opt.course,{exact:true}).filter({visible:true});
    await target.first().waitFor({timeout:7000}).catch(()=>{});
    await delay(400);
    if (!coursePage(ctx) && await target.count()===1) {
      await target.click({timeout:6000}).catch(()=>{});
      for(let i=0;i<15 && !coursePage(ctx);i++)await delay(200);
    }
    page=coursePage(ctx);
    if(!page) {
      log('未能唯一定位课程。请在该窗口中打开目标学期和班级的课程详情，最多等 5 分钟。');
      const end=Date.now()+300000;
      while(!page && ctx.pages().length && Date.now()<end) {
        await delay(400);
        page=coursePage(ctx);
      }
    }
  }
  check(page,'未打开课程详情');
  const id=detail(page);
  check(id && (!opt.id || id===opt.id),'当前不是目标学生课程，未下载');
  await label(page,'互动课件').waitFor({timeout:20000});
  if(opt.course) {
    const ok=await page.getByText(opt.course,{exact:true}).filter({visible:true})
      .first().waitFor({timeout:7000}).then(()=>true,()=>false);
    check(ok,'课程名称与目标不一致，请确认课程全名与班级');
  }
  await delay(500);
  check(id===detail(page),'页面课程发生变化');
  return {page,id};
}

async function capture(page,suffix,action) {
  const [response]=await Promise.all([
    page.waitForResponse(r=>{
      const u=new URL(r.url());
      return u.origin===API && u.pathname.toLowerCase().endsWith(suffix.toLowerCase())
        && r.request().method()!=='OPTIONS';
    },{timeout:22000}), action()
  ]);
  check(response.ok(),'课程请求未成功，请检查登录状态');
  const data=(await response.json())?.data;
  check(data && typeof data==='object','未收到预期的课程数据');
  return data;
}

async function openTab(page,group,id) {
  check(detail(page)===id,'页面已离开指定课程');
  const button=label(page,group);
  // 选中状态下再次点击通常不发请求。先切到相邻的列表，再读取目标列表。
  if(await button.evaluate(e=>e.classList.contains('is-active')||e.getAttribute('aria-selected')==='true')) {
    const other=group==='互动课件'?'资料':'互动课件';
    await capture(page,'/CourseMeans/getCourseContent',()=>label(page,other).click({timeout:8000}));
    await delay(280);
  }
  const data=await capture(page,'/CourseMeans/getCourseContent',()=>button.click({timeout:8000}));
  check(id===detail(page),'课程发生变化，拒绝混合数据');
  check(Array.isArray(data.list) && data.list.length===Number(data.total) && !(Number(data.pageTotal)>1),
    group+'的列表不完整或出现分页，请逐页核对，不能按整栏成功处理');
  if(data.list.length) {
    const first=page.locator(TITLES).filter({hasText:exact(data.list[0].title)}).first();
    await first.waitFor({timeout:9000});
  }
  await delay(200);
  return jobsFor(group,data.list,id);
}

async function catalog(page,id,sections) {
  const result=[];
  for(const group of [...sections.filter(g=>g!=='作业'),...sections.filter(g=>g==='作业')]) {
    result.push(...await openTab(page,group,id));
  }
  return result;
}

function localTime(t) {
  const n=Number(t);
  if (!n || !Number.isFinite(n))return '未设置';
  return new Date((n+28800)*1000).toISOString().slice(0,16).replace('T',' ');
}

async function homework(page,id,job) {
  check(detail(page)===id,'页面已离开目标课程');
  const title=page.locator(TITLES).filter({hasText:exact(job.item.title)});
  check(await title.count()===1,'作业重名或当前不在作业列表');
  const back=page.locator('button.topbar-back-link:visible').filter({hasText:exact('作业')});
  try {
    const h=await capture(page,'/Homework/getHomework',()=>title.click({timeout:7000}));
    check(h.courseid===id && h.title===job.item.title && (!job.item.id||h.id===job.item.id),'作业详情与清单不一致');
    await back.waitFor({timeout:10000});
    const html=h.description||'';
    const {text,rich}=await page.evaluate(s=>{
      // 在惰性模板中提取文本，不把服务器 HTML 加进活动页面。
      const t=document.createElement('template');
      t.innerHTML=s;
      const frag=t.content;
      const rich=!!frag.querySelector('img,video,audio,a,iframe,math,svg,table,object,embed,canvas');
      frag.querySelectorAll('script,style,noscript').forEach(e=>e.remove());
      frag.querySelectorAll('br').forEach(e=>e.replaceWith('\n'));
      frag.querySelectorAll('p,li,div,h1,h2,h3,tr').forEach(e=>e.append('\n\n'));
      return {text:frag.textContent.replace(/\r/g,'').replace(/\n\s*\n/g,'\n\n').trim(),rich};
    },html);
    check(text,'作业无可核对的文本，可能含图片或独立附件');
    check(!/(?:\/(?:sign|token|expires)\/|[?&](?:ticket|token|signature)=)/i.test(text),'正文疑似包含临时链接，未保存');
    const shown=await page.waitForFunction(s=>document.body.innerText.replace(/\s/g,'').includes(s),
      text.replace(/\s/g,''),{timeout:6500}).then(()=>true,()=>false);
    check(shown,'正文与可见页面不一致');
    const partial=rich||!!h.attachment?.length;
    const md=['# '+job.title,'','- 开始时间（北京）　'+localTime(job.item.publish_time),
      '- 截止时间（北京）　'+localTime(h.endtime),'','## 作业原文','',
      text.replace(/</g,'&lt;').replace(/!\[/g,'\\![').replace(/([^\n])\n(?=[^\n])/g,'$1  \n'),''];
    if(partial)md.push('> 本地仅保存可核对的文字。图片、链接、表格或独立附件请回课程详情核对。','');
    return {body:Buffer.from(md.join('\n')),warning:partial?'只保存了文字，富文本或附件需核对':null};
  } finally {
    if(await back.count()===1) {
      await back.click({timeout:7000});
      await page.locator(TITLES).first().waitFor({timeout:10000});
      await delay(260);
    }
  }
}

async function download(page,job,staging) {
  const [dl]=await Promise.all([
    page.waitForEvent('download',{timeout:35000}).catch(()=>null),
    page.goto(job.file.url,{waitUntil:'commit',timeout:30000}).catch(()=>null)
  ]);
  check(dl,'未收到下载，可能需要重新打开课程刷新链接');
  let timer;
  try {
    await Promise.race([dl.saveAs(staging),new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new Problem('下载超过 10 分钟')),600000);
    })]);
  } finally {
    clearTimeout(timer);
    await dl.cancel().catch(()=>{});
    await dl.delete().catch(()=>{});
  }
}
module.exports={openCourse,catalog,homework,download};
