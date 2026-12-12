const panel=document.createElement('dialog');
panel.innerHTML=`<h2>模型询价</h2><label>客户询价原文<textarea rows="4" maxlength="8000" style="width:100%"></textarea></label><pre style="white-space:pre-wrap" aria-live="polite"></pre>
  <section data-external hidden>
    <strong>本次使用外部模型</strong>
    <p data-target dir="ltr"></p>
    <p>继续会把整段询价、已确认线路和货类、候选卡编号及计价条件发送至上方服务。请先移除个人信息并确认有权提供这些资料。外发与批准试算需分别确认。</p>
    <button data-consent>同意本次外发</button> <button data-cancel>取消，不发送</button>
  </section>
  <section data-followup hidden>
    <strong>给客户的补充询问</strong>
    <p data-question></p>
    <button data-copy>复制询问</button> <span role="status" data-feedback></span>
    <label>客户补充回复<textarea rows="3" maxlength="8000" data-reply placeholder="只粘贴客户的新回复，不用重复原文"></textarea></label>
    <button data-append>追加到原文</button> <small>追加后请核对原文，再点「开始询价」。</small>
  </section>
  <label data-choice-label hidden>按这张运价卡计算<select data-choice style="width:100%"></select></label><button data-send>开始询价</button> <button data-yes hidden class="primary">确认本次试算</button> <button data-no hidden class="danger">拒绝</button> <button data-refresh hidden>重新读取状态</button> <button data-sheet hidden class="primary">生成客户报价单</button> <button data-close>关闭</button>`;
panel.className='inquiry-dialog';
document.body.append(panel);
const field=panel.querySelector('textarea'),output=panel.querySelector('pre');
const button=name=>panel.querySelector('[data-'+name+']');
const activeInquiryKey='freightpilot.activeLocalInquiry';
let jobId, timer, needsOriginal=false;
let currentTrial=null;
let consentId;
function resetConsent(){
  consentId=null;
  button('external').hidden=true;
  button('target').textContent='';
  button('send').hidden=false;
}
const reply=button('reply'),question=button('question'),feedback=button('feedback');
function followup(text){
  button('followup').hidden=!text;
  question.textContent=text||'';
  feedback.textContent='';
  button('append').disabled=!(reply.value||'').trim();
}
button('copy').onclick=async()=>{
  const text=question.textContent;
  if(!text)return;
  try{
    await navigator.clipboard.writeText(text);
    if(text===question.textContent)feedback.textContent='已复制，尚未发送。';
  }catch{
    if(text===question.textContent)feedback.textContent='请选中上方询问文字并手动复制。';
  }
};
reply.oninput=()=>{
  button('append').disabled=!reply.value.trim();
  feedback.textContent='';
};
button('append').onclick=()=>{
  if(jobId||field.disabled||!reply.value.trim()||button('followup').hidden)return;
  const combined=field.value+'\n客户补充回复：'+reply.value.trim();
  if(combined.length>8000){
    feedback.textContent='合并后超过 8000 字符，请先精简。原文和回复均已保留。';
    return;
  }
  field.value=combined;
  reply.value='';
  followup(null);
  output.textContent='已保留原文并追加客户回复。请核对有无冲突，再点「开始询价」。';
  field.focus?.();
  field.scrollTop=field.scrollHeight;
};
function setTrial(trial){
  currentTrial=trial;
  button('sheet').hidden=!trial;
}
field.oninput=()=>{
  if(consentId){
    resetConsent();
    output.textContent='询价已修改，尚未外发。请重新开始询价。';
  }
  if(!button('followup').hidden){
    question.textContent='';
    button('copy').hidden=true;
    if(!(reply.value||'').trim())followup(null);
    output.textContent='询价内容已修改，请核对后重新询价。';
  }
  if(!currentTrial)return;
  setTrial(null);
  output.textContent='询价内容已修改，请重新试算。';
};
button('sheet').onclick=()=>{
  if(!currentTrial)return;
  try{sessionStorage.setItem('freightpilot.quoteTrial',JSON.stringify(currentTrial));}
  catch{output.textContent='无法保存试算编号，请允许本标签页使用浏览器存储。';return;}
  location.href='quote-sheet.html';
};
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
panel.onclose=()=>{if(consentId)button('cancel').onclick();};
async function api(path,body){
  const response=await fetch(path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});
  const data=await response.json();
  if(!response.ok){
    const error=Error(data.error || '询价请求失败');
    error.status=response.status;
    if(response.status===428)error.notice=data;
    throw error;
  }
  return data;
}
function display(job){
  followup(job.status==='not_calculated'?job.question:null);
  button('copy').hidden=!job.question;
  setTrial(job.status==='done'?job.trial:null);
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
button('cancel').onclick=()=>{
  resetConsent();
  output.textContent='已取消，本次询价未外发。';
};
button('send').onclick=()=>submit();
button('consent').onclick=()=>{if(consentId)return submit(consentId);};
async function submit(confirmed){
  if(jobId||field.disabled)return;
  if((reply.value||'').trim()){
    feedback.textContent='有尚未追加的回复。请先追加或清空回复。';
    return;
  }
  followup(null);
  setTrial(null);
  resetConsent();
  const previous=++generation;
  field.disabled=button('send').disabled=true;
  output.textContent='正在提交询价…';
  try{
    const job=await api('/inquiries',{prompt:field.value,...(confirmed?{consentId:confirmed}:{})});
    if(previous===generation)display(job);
  }catch(e){
    if(previous!==generation)return;
    output.textContent=e.message;
    field.disabled=button('send').disabled=false;
    if(e.notice?.consentId && panel.open){
      consentId=e.notice.consentId;
      button('target').textContent=e.notice.baseUrl+' · '+e.notice.model;
      button('send').hidden=true;
      button('external').hidden=false;
    }
  }
}
function clearInquiry(){
  ++generation;
  clearTimeout(timer);
  jobId=null;
  needsOriginal=false;
  resetConsent();
  followup(null);
  showChoices(null);
  setTrial(null);
  field.value=reply.value=output.textContent='';
  button('yes').hidden=button('no').hidden=button('refresh').hidden=true;
  field.disabled=button('send').disabled=false;
  try{
    sessionStorage.removeItem(activeInquiryKey);
    sessionStorage.removeItem('freightpilot.quoteTrial');
  }catch{}
  panel.close?.();
  settingsPanel.close?.();
}
for(const event of ['freightpilot:session-ended','freightpilot:quotes-revoked']){
  globalThis.addEventListener?.(event,clearInquiry);
}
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
if(document.querySelector?.('meta[name="local-mode"]')){
  form.querySelector('option[value="external"]').remove();
  panel.querySelector('h2').textContent='本地模型询价';
}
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
