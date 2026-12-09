const panel=document.createElement('dialog');
panel.innerHTML='<h2>本地模型询价</h2><label>客户询价原文<textarea rows="4" maxlength="8000" style="width:100%"></textarea></label><pre style="white-space:pre-wrap" aria-live="polite"></pre><label data-choice-label hidden style="display:block;margin-bottom:12px">按这张运价卡计算<select data-choice style="width:100%"></select></label><button data-send>开始模拟询价</button> <button data-yes hidden>确认本次试算</button> <button data-no hidden>拒绝</button> <button data-refresh hidden>重新读取状态</button> <button data-close>关闭</button>';
panel.style.cssText='width:min(600px,90vw);border:1px solid #ddd;border-radius:12px;padding:24px';
document.body.append(panel);
const field=panel.querySelector('textarea'),output=panel.querySelector('pre');
const button=name=>panel.querySelector('[data-'+name+']');
const activeInquiryKey='freightpilot.activeLocalInquiry';
let jobId, timer, needsOriginal=false;
document.addEventListener('click',async event=>{
  if(!event.target.closest('#local-inquiry'))return;
  panel.showModal();
  if(jobId)return;
  try{jobId=sessionStorage.getItem(activeInquiryKey);}catch{return;}
  if(!jobId)return;
  field.disabled=button('send').disabled=true;
  needsOriginal=true;
  output.textContent='正在读取上次询价状态…';
  await refresh(jobId);
});
button('close').onclick=()=>panel.close();
async function api(path,body){
  const response=await fetch(path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});
  const data=await response.json();
  if(!response.ok){
    const error=Error(data.error || '询价请求失败');
    error.status=response.status;
    throw error;
  }
  return data;
}
function display(job){
  needsOriginal=false;
  const busy=['running','review'].includes(job.status);
  if(!busy || jobId!==job.id){
    // Keep only the pending handle for this tab. The server owns all decisions.
    try{
      if(busy)sessionStorage.setItem(activeInquiryKey,job.id);
      else sessionStorage.removeItem(activeInquiryKey);
    }catch{/* Storage can be unavailable in restricted browser sessions. */}
  }
  jobId=busy?job.id:null;
  field.disabled=busy;button('send').disabled=busy;
  button('yes').hidden=button('no').hidden=job.status!=='review';
  showChoices(job.status==='review'?job.choices:null);
  button('refresh').hidden=true;
  output.textContent=job.detail;
  clearTimeout(timer);
  if(busy)timer=setTimeout(()=>refresh(job.id),800);
}
// Several confirmed cards fit: the operator picks which one is priced. Labels come from the
// local rate store; textContent only.
function showChoices(choices){
  const select=button('choice');
  const list=Array.isArray(choices)&&choices.length>1?choices:[];
  const keys=list.map(c=>c.key).join('\n');
  if(select.dataset.keys!==keys){
    select.replaceChildren(...list.map(c=>{const option=document.createElement('option');option.value=c.key;option.textContent=c.label;return option;}));
    select.dataset.keys=keys;
  }
  button('choice-label').hidden=!list.length;
}
let generation=0;
async function refresh(id){
  if(!id || id!==jobId)return;
  const previous=++generation;
  clearTimeout(timer);
  button('refresh').hidden=true;
  try{
    const job=await api('/inquiries/'+id+(needsOriginal?'?include=prompt':''));
    if(previous===generation){
      if(needsOriginal && typeof job.prompt==='string')field.value=job.prompt;
      display(job);
    }
  }catch(error){
    if(previous!==generation)return;
    if(error.status===404){
      display({id:null,status:'missing',detail:error.message+'。可重新发起询价。'});
      return;
    }
    button('yes').hidden=button('no').hidden=true;
    showChoices(null);
    button('refresh').hidden=false;
    output.textContent='暂时无法读取本次询价状态。请检查工作台连接并重新读取状态。';
  }
}
button('refresh').onclick=()=>refresh(jobId);
button('send').onclick=async()=>{
  button('send').disabled=true;
  try{display(await api('/inquiries',{prompt:field.value}));}
  catch(e){output.textContent=e.message;button('send').disabled=false;}
};
for(const [name,decision] of [['yes','approve'],['no','reject']]){
  button(name).onclick=async()=>{
    const id=jobId;
    const previous=++generation;
    clearTimeout(timer);
    button('yes').hidden=button('no').hidden=true;
    const card=decision==='approve'&&!button('choice-label').hidden?button('choice').value:undefined;
    showChoices(null);
    try{
      const job=await api('/inquiries/'+id,card?{decision,card}:{decision});
      if(previous===generation)display(job);
    }catch{
      if(previous===generation)await refresh(id);
    }
  };
}

const settingsPanel=document.createElement('dialog');
settingsPanel.innerHTML='<h2>模型设置</h2><form><label>模式<select name="mode"><option value="local">本地模型</option><option value="external">外部模型（询价将发往所填地址）</option></select></label><label>API 地址<input name="baseUrl" type="url" required></label><label>模型 ID<input name="model" required></label><label>API 密钥（可选，同一地址留空沿用已存密钥）<input name="apiKey" type="password" autocomplete="off"></label><label><input type="checkbox" name="clearKey">清除已存密钥</label><p role="status"></p><button type="button" data-probe>测试连接</button> <button>保存设置</button> <button type="button" data-dismiss>关闭</button></form>';
document.body.append(settingsPanel);
const form=settingsPanel.querySelector('form');
const statusText=settingsPanel.querySelector('[role=status]');
document.addEventListener('click',async event=>{
  if(!event.target.closest('#model-settings'))return;
  form.reset();
  settingsPanel.showModal();
  try {
    const saved=await api('/model-settings');
    for(const key of ['mode','model','baseUrl'])form.elements[key].value=saved[key];
    statusText.textContent=saved.hasKey?'当前配置已保存密钥。':'';
  } catch(error){statusText.textContent=error.message;}
});
form.onsubmit=async event=>{
  event.preventDefault();
  try {await api('/model-settings',Object.fromEntries(new FormData(form)));form.elements.apiKey.value='';statusText.textContent='已保存，下次询价使用此配置。';}
  catch(error){statusText.textContent=error.message;}
};
form.querySelector('[data-probe]').onclick=async()=>{
  if(!form.reportValidity())return;
  statusText.textContent='正在测试连接和工具调用…';
  try {const result=await api('/model-probe',Object.fromEntries(new FormData(form)));statusText.textContent=result.tools?'连接成功，工具调用成功。':'连接成功，未验证工具调用。';}
  catch(error){statusText.textContent=error.message;}
};
form.querySelector('[data-dismiss]').onclick=()=>settingsPanel.close();
settingsPanel.onclose=()=>{form.elements.apiKey.value='';};
