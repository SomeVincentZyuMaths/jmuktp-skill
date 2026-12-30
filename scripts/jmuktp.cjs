#!/usr/bin/env node
'use strict';
const fs=require('node:fs/promises');
const {existsSync}=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {execSync}=require('node:child_process');
const {createInterface}=require('node:readline/promises');
const {HELP,Problem,check,explain,parse,display,matches,choose}=require('./core.cjs');
const {openCourse,catalog}=require('./platform.cjs');
const {assign,verify,save}=require('./archive.cjs');

function baseDir() {
  const dir=process.env.JMUKTP_TEMP_DIR;
  check(!dir || path.isAbsolute(dir),'JMUKTP_TEMP_DIR 请使用绝对路径');
  return dir || path.join(os.tmpdir(),'jmuktp');
}
async function temporary(fn) {
  const base=path.resolve(baseDir());
  await fs.mkdir(base,{recursive:true});
  const parent=await fs.realpath(base);
  const tmp=await fs.mkdtemp(path.join(parent,'run-'));
  try {return await fn(tmp);}
  finally {
    const real=await fs.realpath(tmp);
    check(path.dirname(real)===parent && path.basename(real)===path.basename(tmp) &&
      /^run-[a-z0-9]{6}$/i.test(path.basename(tmp)) && !(await fs.lstat(tmp)).isSymbolicLink(),
      '临时目录路径变化，停止清理');
    await fs.rm(real,{recursive:true,force:true,maxRetries:6,retryDelay:400}).catch(()=>{
      throw new Problem('临时配置仍被占用，请检查本次运行目录 '+tmp);
    });
  }
}
async function driver(tmp) {
  const local=path.join(__dirname,'node_modules','playwright-core');
  if(existsSync(local))return require(local).chromium;
  for(const name of ['package.json','package-lock.json'])
    await fs.copyFile(path.join(__dirname,name),path.join(tmp,name));
  try {
    execSync('npm ci --ignore-scripts --no-audit --no-fund --fetch-retries=1 --fetch-timeout=20000',{
      cwd:tmp,stdio:'pipe',timeout:90000,windowsHide:true,env:{...process.env,TEMP:tmp,TMP:tmp,TMPDIR:tmp}
    });
  } catch {throw new Problem('无法准备 Playwright 驱动，请检查 npm 与网络');}
  return require(path.join(tmp,'node_modules','playwright-core')).chromium;
}

async function browser(tmp,chromium,headless=false) {
  const executablePath=[process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(process.env.LOCALAPPDATA||'','Google/Chrome/Application/chrome.exe'),
    '/usr/bin/google-chrome','/usr/bin/chromium','/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].find(p=>p&&existsSync(p));
  check(executablePath,'请安装 Chrome 或用 CHROME_PATH 指定浏览器程序');
  return chromium.launchPersistentContext(path.join(tmp,'profile'),{
    executablePath,chromiumSandbox:true,headless,acceptDownloads:true,viewport:null,
    downloadsPath:path.join(tmp,'incoming'),args:['--disable-sync','--no-default-browser-check','--window-size=1320,900'],
    handleSIGINT:false,handleSIGTERM:false,env:{...process.env,TMP:tmp,TEMP:tmp,TMPDIR:tmp}
  });
}
async function prompt() {
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try {
    const result=await rl.question('请输入匹配项序号，用逗号分隔。直接回车取消下载。\n');
    return result;
  } finally {rl.close();}
}
async function execute(ctx,opt,tmp,log=console.log,select=prompt) {
  const session=await openCourse(ctx,opt,log);
  const jobs=assign(await catalog(session.page,session.id,opt.sections));
  const rows=jobs.filter(j=>matches(j,opt));
  log('所选栏目共 '+jobs.length+' 项，匹配 '+rows.length+' 项');
  rows.forEach((j,i)=>{
    const title=j.title && j.title!==j.name && j.group!=='作业'?'  · 条目 '+j.title:'';
    const local=j.local && j.local!==j.name?'  · 保存为 '+j.local:'';
    const date=/^\d{4}-\d\d-\d\d( \d\d:\d\d(:\d\d)?)?$/.test(j.file?.date)?'  · '+j.file.date:'';
    log((i+1)+'. ['+j.group+'] '+j.name+title+date+local+
      (j.issue?'  [不可直接下载 · '+j.issue+']':j.group==='作业'?'  [作业原文]':''));
  });
  const absent=[];
  for(const key of ['names','words','titles'])for(const k of opt[key]){
    const n=rows.filter(j=>matches(j,{...opt,[key]:[k]})).length;
    if(!n)absent.push(k);
    if(opt.cmd==='get' && key==='names' && n>1) {
      throw new Problem('精确文件名匹配到多条记录，请用 --title 或 --section 缩小范围，或用 pick 选编号');
    }
  }
  for(const k of absent)log('未匹配  '+display(k));
  if(opt.cmd==='list')return absent.length?2:0;
  if(!rows.length)return 2;
  const picked=opt.cmd==='pick'?choose(rows,await select()):rows;
  if(!picked.length){log('已取消，没有下载文件');return 0;}
  const result=await save(session,picked,opt.out,tmp,log);
  return result.failed || result.partial || absent.length ? 2 : 0;
}
async function main(argv) {
  const opt=parse(argv);
  if(opt.cmd==='help'){console.log(HELP);return 0;}
  if(opt.cmd==='verify')return await verify(opt.out)?2:0;
  return temporary(async tmp=>{
    const chromium=await driver(tmp);
    const ctx=await browser(tmp,chromium);
    const close=()=>ctx.close().catch(()=>{});
    process.once('SIGINT',close);
    process.once('SIGTERM',close);
    try {return await execute(ctx,opt,tmp);}
    finally {
      process.off('SIGINT',close);process.off('SIGTERM',close);
      await close();
    }
  });
}
if(require.main===module)main(process.argv.slice(2)).then(n=>{process.exitCode=n;},e=>{
  // Playwright 错误可能包括临时下载地址，避免输出原始异常。
  console.error('停止  '+explain(e,'页面结构、网络、浏览器或本地目录异常，请检查后再试'));
  process.exitCode=1;
});
module.exports={browser,driver,temporary,execute};
