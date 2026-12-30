'use strict';
const path = require('node:path');
const { createHash } = require('node:crypto');
const { parseArgs } = require('node:util');

const HOME = 'https://kt.jmu.edu.cn';
const API = 'https://ktopenapi.jmu.edu.cn';
const GROUPS = ['互动课件','作业','资料'];
const HELP = [
  'node scripts/jmuktp.cjs list|pick|get --course "课程全名" [--url "课程链接"] [选项]',
  'node scripts/jmuktp.cjs verify --out "已有的归档目录"',
  '可单独用 --url 代替 --course。登录和手机验证在新 Chrome 窗口内完成。',
  'list 只列清单。pick 在同一登录中按编号选择。get 直接获取匹配项。',
  'pick 和 get 必须指定 --out。get 还要指定下列筛选条件或明确使用 --all。',
  '--section 互动课件,作业,资料   栏目可用中文或英文逗号分隔。资料指学习资料。',
  '--name "文件名或作业标题"     精确匹配，可重复。作业也可用导出的 .md 文件名。',
  '--contains "关键词"           包含匹配，可重复。与 --name 二选一。',
  '--title "条目关键词"          按平台条目标题包含匹配，可重复。与附件条件取交集。',
  '--ext pdf,docx               与名称条件取交集。作业原文格式为 md。',
  '--all                        获取明确指定栏目的全部条目，只能与 --section 合用。',
  '同类关键词取并集。--help 仅显示帮助。'
].join('\n');

class Problem extends Error {}
function check(ok, why) { if (!ok) throw new Problem(why); }
function explain(e, fallback='操作未完成，请检查网络、浏览器和当前页面') {
  return e instanceof Problem ? e.message : fallback;
}
const hash = v => createHash('sha256').update(v).digest('hex');
const norm = s => String(s).normalize('NFC').trim().toLowerCase();
const csv = arr => [...new Set((arr||[]).flatMap(s=>s.split(/[,，]/).map(i=>i.trim())))];
function display(v) {
  return String(v??'').replace(/https?:\/\/\S+|\/(?:token|sign|ticket)\/\S+|(?:token|ticket|authorization)\s*[=:]\s*\S+/ig,'[链接已省略]')
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,' ').trim();
}

function courseId(s) {
  try {
    const u=new URL(s);
    if (u.origin!==HOME || u.username || u.password || u.pathname!=='/' ||
        !u.hash.startsWith('#/main/classDetail?')) return null;
    const query=new URLSearchParams(u.hash.slice(u.hash.indexOf('?')+1));
    const id=query.get('courseid');
    if (query.getAll('courseid').length!==1 || !id || !/^[a-zA-Z0-9_-]{4,150}={0,2}$/.test(id)) return null;
    if (query.getAll('courserole').length>1 || (query.has('courserole') && query.get('courserole')!=='0')) return null;
    return id;
  } catch {return null;}
}
function parse(argv) {
  if (argv.includes('--help') || !argv.length) return {cmd:'help'};
  const [cmd,...args]=argv;
  check(['list','pick','get','verify'].includes(cmd),'请指定 list、pick、get 或 verify');
  const single={type:'string'}, multi={type:'string',multiple:true};
  let v, tokens;
  try {
    ({values:v,tokens}=parseArgs({args,strict:true,tokens:true,options:{
      course:single,url:single,out:single,section:multi,name:multi,contains:multi,title:multi,ext:multi,all:{type:'boolean'}
    }}));
  } catch { throw new Problem('无法解析参数，请用 --help 检查。请勿在命令行输入账号、密码或验证码'); }
  for (const n of ['out','course','url','all']) {
    check(tokens.filter(t=>t.name===n).length<=1,'参数不能重复 --'+n);
  }
  for(const t of tokens) if(typeof t.value==='string') check(t.value.trim().length>0,'筛选条件和参数不能为空');
  if (cmd!=='list') check(v.out,'请用 --out 明确指定该课程的保存目录');
  const out=v.out && path.resolve(v.out);
  if (cmd==='verify') {
    check(Object.keys(v).length===1,'verify 只接受 --out');
    return {cmd,out};
  }
  check(cmd!=='list'||!out,'list 不写文件，无需 --out');
  const id=v.url?courseId(v.url):null;
  check(!v.url || id,'仅接受集美大学智慧教学平台的学生课程详情链接');
  check(v.course || id,'请用 --course 指定课程全名，或用 --url 指定学生课程链接');
  const sections=v.section?csv(v.section):GROUPS;
  check(sections.length && sections.every(g=>GROUPS.includes(g)),'栏目仅支持互动课件、作业、资料');
  const names=(v.name||[]).map(norm), words=(v.contains||[]).map(norm);
  const exts=csv(v.ext).map(e=>norm(e).replace(/^\./,''));
  check(exts.every(e=>/^[a-z0-9]{1,12}$/.test(e)),'扩展名无效');
  check(!names.length||!words.length,'--name 和 --contains 不能同时使用');
  const titles=(v.title||[]).map(norm);
  const filtered=names.length+words.length+titles.length+exts.length>0;
  if (v.all) check(cmd==='get' && v.section && !filtered,'--all 仅用于 get，需明确栏目且不能与筛选条件混用');
  if (cmd==='get') check(filtered||v.all,'get 需要筛选条件，下载整个栏目请同时指定 --section 和 --all');
  return {cmd,id,course:v.course?.trim(),out,sections,names,words,titles,exts};
}

function safeName(input) {
  const name=display(input).normalize('NFC').replace(/[<>:"/\\|?*]/g,'_').replace(/[. ]+$/,'');
  check(name && name.length<=190 && !/^(con|aux|prn|nul|com\d|lpt\d|conin\$|conout\$)\s*(\.|$)/i.test(name),
    '文件名为空、过长或属于 Windows 保留名');
  return name;
}
function urlAllowed(url) {
  try {
    const u=new URL(url);
    return u.origin===API && !u.username && !u.password && u.pathname.startsWith('/File/download/');
  } catch{return false;}
}
function jobsFor(group,items,id) {
  const jobs=[];
  for(const item of items) {
    check(!item.courseid || item.courseid===id,'返回的记录与课程不符，已停止');
    const title=display(item.title);
    const base={group,title,item};
    if(group==='作业') {
      jobs.push({...base,name:title+'.md',issue:!title?'缺少作业标题':null});
      continue;
    }
    const permitted=String(group==='互动课件'?item.task?.allowdown:item.candownload)==='1';
    if(!Array.isArray(item.attachment)||!item.attachment.length) {
      jobs.push({...base,name:title,issue:'无独立附件，可能为文件夹或在线内容'});
      continue;
    }
    for(const a of item.attachment) {
      const name=display(a?.name);
      const issue=!permitted?'没有确认开放下载':!name?'附件缺少文件名':
        !urlAllowed(a.url)?'非已知的学校下载地址':null;
      jobs.push({...base,name:name||title,file:a,issue});
    }
  }
  return jobs;
}
function matches(job,opt) {
  const names=[norm(job.name)];
  if(job.group==='作业')names.push(norm(job.title));
  return opt.sections.includes(job.group)
    && (!opt.titles.length||opt.titles.some(t=>norm(job.title).includes(t)))
    && (!opt.names.length||opt.names.some(s=>names.includes(s)))
    && (!opt.words.length||opt.words.some(s=>names.some(n=>n.includes(s))))
    && (!opt.exts.length||opt.exts.includes(path.extname(job.name).slice(1).toLowerCase()));
}
function choose(rows,s) {
  if(!s.trim())return [];
  const a=csv([s]);
  check(a.every(n=>/^[1-9]\d*$/.test(n)&&Number(n)<=rows.length),'序号无效，未下载任何文件');
  return a.map(n=>rows[Number(n)-1]);
}

module.exports={HOME,API,GROUPS,HELP,Problem,check,explain,display,hash,parse,courseId,
  safeName,urlAllowed,jobsFor,matches,choose};
