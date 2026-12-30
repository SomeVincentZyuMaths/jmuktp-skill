'use strict';
const fs=require('node:fs/promises');
const {createReadStream,constants}=require('node:fs');
const path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const {GROUPS,check,Problem,explain,hash,safeName,urlAllowed}=require('./core.cjs');
const {download,homework}=require('./platform.cjs');
const NAME='jmuktp-清单.json';

const stat=async p=>fs.lstat(p).catch(e=>{if(e.code!=='ENOENT')throw e;return null;});
async function directory(p,create=false) {
  if(create)await fs.mkdir(p,{recursive:true});
  const s=await stat(p);
  check(s?.isDirectory()&&!s.isSymbolicLink(),'本地目录不存在或是链接，请指定普通文件夹');
}
async function filePath(out,group,name,create=false) {
  check(GROUPS.includes(group)&&safeName(name)===name,'清单路径不安全');
  const dir=path.join(out,group);
  await directory(dir,create);
  return path.join(dir,name);
}
async function inspect(file,name,expected) {
  const s=await stat(file);
  check(s?.isFile() && !s.isSymbolicLink() && s.size>0,'文件缺失、为空或为链接');
  if(Number(expected)>0)check(s.size===Number(expected),'实际字节数与平台记录不符');
  const head=Buffer.alloc(Math.min(1024,s.size)),tail=Buffer.alloc(Math.min(65560,s.size));
  const fp=await fs.open(file,'r');
  try {
    await fp.read(head,0,head.length,0);
    await fp.read(tail,0,tail.length,s.size-tail.length);
  } finally {await fp.close();}
  const ext=path.extname(name).toLowerCase();
  check(!/^\s*<(?:html\b|!doctype\s+html)/i.test(head.toString()),'文件实为网页，未收录');
  if(ext==='.pdf')check(head.includes('%PDF-')&&tail.includes('%%EOF'),'PDF 标志不完整');
  if(['.zip','.docx','.pptx','.xlsx'].includes(ext))
    check(head.subarray(0,2).toString()==='PK'&&tail.includes(Buffer.from([80,75,5,6])),'压缩文件标志不完整');
  if(ext==='.exe')check(head.subarray(0,2).toString()==='MZ','程序文件头不符');
  const sha=createHash('sha256');
  for await (const chunk of createReadStream(file))sha.update(chunk);
  return {bytes:s.size,sha256:sha.digest('hex')};
}
async function load(out,scope) {
  let p=path.join(out,NAME);
  if(!await stat(p)) {
    if(scope)return {version:1,scope,items:[]};
    p=path.join(out,'清单.json'); // 兼容旧版单课程归档，只用于离线校验。
  }
  check((await stat(p))?.isFile(),'未找到可校验的清单');
  const obj=JSON.parse(await fs.readFile(p,'utf8'));
  check(!scope || obj.scope===scope && obj.version===1,'该目录绑定了另一门课或清单版本不符，请另选目录');
  check(Array.isArray(obj.items),'清单格式错误');
  const keys=new Set();
  for(const i of obj.items) {
    const key=(i.group+'/'+i.name).toLowerCase();
    check(GROUPS.includes(i.group)&&safeName(i.name)===i.name&&Number.isSafeInteger(i.bytes)&&i.bytes>0&&
      /^[a-f0-9]{64}$/.test(i.sha256)&&!keys.has(key),'清单包含冲突或无效记录');
    keys.add(key);
  }
  return obj;
}
async function write(out,manifest) {
  const p=path.join(out,NAME),temp=p+'.'+randomUUID()+'.tmp';
  try {
    await fs.writeFile(temp,JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
    await fs.rename(temp,p);
  } finally { await fs.unlink(temp).catch(()=>{}); }
}
async function verify(out,log=console.log) {
  await directory(out);
  const {items}=await load(out);
  check(items.length,'清单中没有文件');
  let failed=0,bytes=0;
  for(const i of items) {
    try {
      const p=await filePath(out,i.group,i.name);
      const fresh=await inspect(p,i.name,i.bytes);
      check(fresh.sha256===i.sha256,'SHA-256 不符');
      bytes+=fresh.bytes;
    } catch(e) {failed++;log('异常  '+i.group+'/'+i.name+'  '+explain(e,'无法读取文件'));}
  }
  log('校验通过 '+(items.length-failed)+' 项，异常 '+failed+' 项，共 '+bytes+' 字节');
  return failed;
}

function assign(rows) {
  const used=new Map();
  for(const j of rows) {
    try {
      j.local=safeName(j.name);
      j.key=hash(JSON.stringify([j.group,j.item.id||j.title,j.file?.fileid||j.name]));
      const id=j.group+'/'+j.local.toLowerCase();
      if(!used.has(id)) used.set(id,[]);
      used.get(id).push(j);
    } catch(e){j.issue=explain(e);}
  }
  for(const items of used.values())if(items.length>1) {
    const seen=new Set();
    for(const j of items) {
      if(j.group==='作业'||seen.has(j.key))j.issue='重名条目无法唯一定位';
      seen.add(j.key);
      const {name,ext}=path.parse(j.local);
      j.local=safeName(name.slice(0,156)+' ['+j.key.slice(0,10)+']'+ext);
    }
  }
  return rows;
}

async function save(session,rows,out,tmp,log=console.log) {
  const {page,id}=session;
  await directory(out,true);
  const manifest=await load(out,hash(id));
  const summary={saved:0,skipped:0,failed:0,partial:0};
  let dlPage;
  try {
    for (const j of rows) {
      const group=j.group,name=j.local;
      const p=path.join(tmp,randomUUID()+'.part');
      try {
        check(!j.issue,j.issue);
        const dest=await filePath(out,group,name,true);
        const prev=manifest.items.find(i=>i.group===group&&i.name.toLowerCase()===name.toLowerCase());
        check(!prev||prev.key===j.key,'旧清单中的同名条目来源不同，已保留原文件');
        const exists=await stat(dest);
        const size=j.file?.orgin_size || j.file?.original_size;
        const stamp=hash(JSON.stringify([j.file?.date,size]));
        let current,warning;
        if(exists) {
          current=await inspect(dest,name);
          check(!prev||prev.sha256===current.sha256,'已有文件被修改，未覆盖');
          if(prev && j.file && prev.stamp===stamp && Number(size)===current.bytes) {
            summary.skipped++;log('已校验  '+group+'/'+name);continue;
          }
        }
        if(group==='作业') {
          const text=await homework(page,id,j);
          warning=text.warning;
          await fs.writeFile(p,text.body,{flag:'wx'});
        } else {
          check(urlAllowed(j.file?.url),'附件地址不符合预期');
          for(let i=0;i<2;i++) {
            if(!dlPage||dlPage.isClosed())dlPage=await page.context().newPage();
            try {await download(dlPage,j,p);break;}
            catch(e) {
              await dlPage.close().catch(()=>{});
              if(i===1)throw e;
              await fs.unlink(p).catch(()=>{});
              await delay(1200);
            }
          }
        }
        const meta=await inspect(p,name,size);
        if(current) {
          check(current.sha256===meta.sha256,'同名文件与收到的内容不同，已保留原文件，请另选目录');
        } else {
          await fs.copyFile(p,dest,constants.COPYFILE_EXCL);
          if(process.platform==='win32' && j.file) {
            await fs.writeFile(dest+':Zone.Identifier','[ZoneTransfer]\r\nZoneId=3\r\n').catch(()=>{});
          }
          const copied=await inspect(dest,name,meta.bytes);
          check(copied.sha256===meta.sha256,'落盘后哈希不符');
        }
        const record={group,name,key:j.key,stamp,...meta};
        if(warning)record.warning=warning;
        if(prev)manifest.items[manifest.items.indexOf(prev)]=record;
        else manifest.items.push(record);
        await write(out,manifest);
        if(warning){summary.partial++;log('需核对  '+name+'  '+warning);}
        if(current)summary.skipped++;else summary.saved++;
        log((current?'已校验  ':'已保存  ')+group+'/'+name);
      } catch(e) {
        summary.failed++;log('未保存  '+group+'/'+j.name+'  '+explain(e,'页面、下载或本地写入异常'));
      } finally {await fs.unlink(p).catch(()=>{});}
      await delay(180);
    }
  } finally {if(dlPage)await dlPage.close().catch(()=>{});}
  log('新增 '+summary.saved+'，复用 '+summary.skipped+'，未保存 '+summary.failed+'，需核对 '+summary.partial);
  return summary;
}
module.exports={assign,save,inspect,verify};
