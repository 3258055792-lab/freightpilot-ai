const panel=document.createElement('dialog');
panel.innerHTML=`<h2>模型询价</h2>
  <div class="inquiry-ticket" data-ticket hidden>
    <a data-shipment href="shipments.html">同票跟进</a>
    <button type="button" data-fresh hidden>另开一票</button>
    <button type="button" data-example hidden>填入巴西海运示例</button>
  </div>
  <p data-replacing class="notice" hidden></p>
  <label>客户询价原文<textarea rows="3" placeholder="粘贴客户原文。信息不全时可生成补问，试算前由你确认。" maxlength="8000" style="width:100%"></textarea></label>
  <section data-activity hidden aria-label="本次执行记录">
    <div class="inquiry-progress"><strong data-stage></strong><span data-gate></span></div>
    <div class="inquiry-tools"><span data-model-count></span><span data-find-count></span><span data-quote-count></span></div>
  </section>
  <pre data-fp-status style="white-space:pre-wrap" aria-live="polite"></pre>
  <section data-external hidden>
    <strong>本次使用外部模型</strong>
    <p data-target dir="ltr"></p>
    <p>继续会把整段询价、已确认线路和货类、候选卡编号及计价条件发送至上方服务。请先移除个人信息并确认有权提供这些资料。外发与批准试算需分别确认。</p>
    <button data-consent>同意本次外发</button> <button data-cancel>取消，不发送</button>
  </section>
  <section data-followup hidden>
    <strong data-heading>给客户的补充询问</strong>
    <p data-question translate="no"></p>
    <button data-copy>复制询问</button> <span role="status" data-feedback></span>
    <label>客户补充回复<textarea rows="2" maxlength="8000" data-reply placeholder="只粘贴客户的新回复，不用重复原文"></textarea></label>
    <button data-append>追加到原文</button> <small>追加后请核对原文，再点「开始询价」。</small>
  </section>
  <label data-choice-label hidden>按这张运价卡计算<select data-choice style="width:100%"></select></label>
  <div class="inquiry-actions">
    <button data-send>开始询价</button> <button data-yes hidden class="primary">确认本次试算</button> <button data-no hidden class="danger">拒绝</button>
    <button data-refresh hidden>重新读取状态</button> <button data-sheet hidden class="primary">生成客户报价单</button>
    <button data-revise hidden>客户改需求</button> <button data-close>关闭</button>
  </div>`;
panel.className='inquiry-dialog';
document.body.append(panel);
const field=panel.querySelector('textarea'),output=panel.querySelector('pre');
const button=name=>panel.querySelector('[data-'+name+']');
const activeInquiryKey='freightpilot.activeLocalInquiry';
let jobId, timer, needsOriginal=false, reselect=false;
let currentTrial=null, completedId=null, trialTimer;
let consentId;
const signedIn=!!document.querySelector?.('meta[name="workbench-user"]');
const demo=signedIn&&document.querySelector('meta[name="local-mode"]')?.content==='demo';
let shipment=null;
function showShipment(ref,busy=false){
  shipment=ref;
  button('ticket').hidden=!signedIn;
  button('fresh').hidden=!ref||busy;
  button('example').hidden=!demo||!!ref||busy;
  button('shipment').href=ref?'shipments.html?id='+encodeURIComponent(ref.id):'shipments.html';
  button('shipment').textContent=ref?ref.id+' · 第 '+ref.revision+' 版 ↗':'同票跟进 ↗';
  button('replacing').hidden=!ref?.number;
  button('replacing').textContent=ref?.number?'重新提交将使 '+ref.number+' 失效。若是新客户，请另开一票。':'';
}
showShipment(null);
button('fresh').onclick=()=>{
  if(jobId||field.disabled)return;
  clearInquiry();
  panel.showModal();
  field.focus?.();
};
button('example').onclick=()=>{
  if(jobId||field.disabled||!demo||shipment)return;
  if(field.value.trim()&&!confirm((globalThis.FPLocale?.t || (v => v))('使用合成示例替换当前输入？')))return;
  field.value='您好，想从宁波走海运到巴西，目的港是桑托斯。塑料收纳盒，普货，不带电，整票共30箱，总毛重400公斤，总体积3立方米。请帮忙算一下拼箱运费和文件费。';
  field.oninput();
};
function resetConsent(){
  consentId=null;
  button('external').hidden=true;
  button('target').textContent='';
  button('send').hidden=false;
}
const reply=button('reply'),question=button('question'),feedback=button('feedback');
function followup(text,revision=false){
  button('followup').hidden=!text&&!revision;
  button('heading').textContent=revision?'追加客户的新要求':'给客户的补充询问';
  button('copy').hidden=!text;
  question.textContent=text||'';
  feedback.textContent='';
  button('append').disabled=!(reply.value||'').trim();
}
function showActivity(job){
  const a=job?.activity;
  const section=button('activity');
  section.hidden=!a;
  if(!a)return;
  section.dataset.state=job.status;
  const labels={running:'处理中',review:'等待人工核对',done:'内部试算完成',error:'处理未完成',not_calculated:job.question?'需要补充信息':'未生成试算'};
  button('stage').textContent=a.decision==='rejected'?'操作员已拒绝':a.decision==='expired'?'确认已过期':labels[job.status]||'本次执行记录';
  const decisions={rejected:'未试算',expired:'未试算',approved:'已确认本次试算',none:job.status==='running'?'尚未试算':'未进入试算'};
  button('gate').textContent=job.status==='review'
    ? '确认剩余 '+Math.floor(a.remainingSeconds/60)+':'+String(a.remainingSeconds%60).padStart(2,'0')
    : decisions[a.decision];
  button('model-count').textContent='模型应答 '+a.responses+' 次';
  button('find-count').textContent='查卡 '+a.searches+' 次'+(a.searches?'（最近 '+a.lastMatches+' 张）':'');
  button('quote-count').textContent='申请试算 '+a.requests+' 次';
}
button('revise').onclick=()=>{
  if(jobId||field.disabled||button('revise').hidden)return;
  // Editing is a fresh inquiry. Reopening this form must never approve or send anything.
  setTrial(null);
  showActivity(null);
  followup(null,true);
  output.textContent='原文已保留。补充新要求后需重新询价和确认，旧金额不会用于新报价。';
  reply.focus?.();
};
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
  showActivity(null);
  followup(null);
  output.textContent='已保留原文并追加客户回复。请核对有无冲突，再点「开始询价」。';
  field.focus?.();
  field.scrollTop=field.scrollHeight;
};
function retireTrial(message){
  setTrial(null);
  showActivity(null);
  output.textContent=message;
}
function setTrial(trial,job){
  clearTimeout(trialTimer);
  currentTrial=trial;
  completedId=trial?job.id:null;
  button('sheet').disabled=false;
  button('sheet').hidden=!trial;
  button('revise').hidden=!trial;
  if(trial&&Number.isFinite(job.trialRemainingMs)){
    trialTimer=setTimeout(()=>{
      if(currentTrial===trial)retireTrial('试算已过期。原文已保留，请重新询价。');
    },job.trialRemainingMs);
  }
}
field.oninput=()=>{
  showActivity(null);
  button('revise').hidden=true;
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
async function recheckTrial(openSheet){
  if(!currentTrial||!completedId||button('sheet').disabled)return;
  const trial=currentTrial, id=completedId;
  button('sheet').disabled=true;
  let job;
  try{job=await api('/inquiries/'+id);}
  catch(error){
    if(currentTrial!==trial)return;
    return retireTrial(error.status===404?'试算已失效。原文已保留，请重新询价。':'无法核验当前试算，请检查连接后重新询价。');
  }
  // An edit, logout, expiry or a newer request wins over this late response.
  if(currentTrial!==trial)return;
  if(job.id!==id||job.status!=='done'||job.trial?.id!==trial.id||job.trial.book!==trial.book||job.trialRemainingMs<=0){
    return retireTrial('试算已失效。原文已保留，请重新询价。');
  }
  setTrial(job.trial,job);
  if(!openSheet||!panel.open)return;
  try{sessionStorage.setItem('freightpilot.quoteTrial',JSON.stringify(job.flow?{...job.trial,shipmentId:job.flow.id,revision:job.flow.revision}:job.trial));}
  catch{output.textContent='无法保存试算编号，请允许本标签页使用浏览器存储。';return;}
  location.href='quote-sheet.html';
}
button('sheet').onclick=()=>recheckTrial(true);
document.addEventListener('click',async event=>{
  if(!event.target.closest('#local-inquiry'))return;
  panel.showModal();
  if(currentTrial)return recheckTrial(false);
  if(jobId)return;
  try{jobId=sessionStorage.getItem(activeInquiryKey);}catch{return;}
  if(!jobId)return;
  field.disabled=button('send').disabled=true;
  needsOriginal=true;
  reselect=true;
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
  showShipment(job.flow||null,['running','review'].includes(job.status));
  showActivity(job);
  followup(job.status==='not_calculated'?job.question:null);
  setTrial(job.status==='done'?job.trial:null,job);
  button('revise').hidden=job.status!=='done'&&(job.status!=='not_calculated'||!!job.question);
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
  // 页面上显示的可能是译文，和译文比较，避免每次轮询都重写、打断正在选中的文字。
  if(output.textContent!==(globalThis.FPLocale?.t(job.detail)??job.detail))output.textContent=job.detail;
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
    const options=list.map(c=>{const option=document.createElement('option');option.value=c.key;option.textContent=c.label;return option;});
    // On restoration a prior choice may have been lost. Never fall back silently to the first card.
    if(reselect&&options.length){
      const placeholder=document.createElement('option');
      placeholder.value='';
      placeholder.textContent='已恢复询价，请重新选择运价卡';
      options.unshift(placeholder);
    }
    select.replaceChildren(...options);
    select.dataset.keys=keys;
  }
  button('choice-label').hidden=!list.length;
  button('yes').disabled=!!list.length&&!select.value;
}
button('choice').onchange=()=>{button('yes').disabled=!button('choice').value;};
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
    reselect=true;
    button('yes').hidden=button('no').hidden=true;
    showActivity(null);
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
  reselect=false;
  if((reply.value||'').trim()){
    feedback.textContent='有尚未追加的回复。请先追加或清空回复。';
    return;
  }
  if(shipment?.number&&!confirmed&&!confirm((globalThis.FPLocale?.t || (v => v))('提交新版将停止原报价的导出和下单，是否继续？')))return;
  followup(null);
  setTrial(null);
  showActivity(null);
  resetConsent();
  const previous=++generation;
  field.disabled=button('send').disabled=true;
  output.textContent='正在提交询价…';
  try{
    const job=await api('/inquiries',{prompt:field.value,...(signedIn?{flow:shipment||{}}:{}),...(confirmed?{consentId:confirmed}:{})});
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
  showShipment(null);
  clearTimeout(timer);
  jobId=null;
  needsOriginal=false;
  resetConsent();
  followup(null);
  showActivity(null);
  showChoices(null);
  setTrial(null);
  field.readOnly=false;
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
    if(!id||button(name).hidden||button(name).disabled)return;
    const previous=++generation;
    clearTimeout(timer);
    showActivity(null);
    button('yes').hidden=button('no').hidden=true;
    const card=decision==='approve'&&!button('choice-label').hidden?button('choice').value:undefined;
    showChoices(null);
    try{
      const job=await api('/inquiries/'+id,card?{decision,card}:{decision});
      if(previous===generation)display(job);
    }catch{
      reselect=true;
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

// A deep link may open a form, never submit it. Do not put a transcript in the URL or browser storage.
async function openShipmentForm(){
  const url=new URL(location.href);
  const id=url.searchParams.get('revise');
  if(!id&&!url.searchParams.has('inquiry'))return;
  history.replaceState(null,'',url.pathname+url.hash);
  let pending;
  try{pending=sessionStorage.getItem(activeInquiryKey);}catch{}
  if(pending){document.querySelector('#local-inquiry')?.click();return;}
  panel.showModal();
  if(!id)return;
  const stamp=generation;
  field.disabled=button('send').disabled=true;
  output.textContent='正在核对这票的最新版本…';
  try{
    const data=await api('/shipments/'+encodeURIComponent(id));
    if(stamp!==generation)return;
    if(data.order||data.id!==id)throw Error('这票已锁定，不能改写。');
    showShipment({id,revision:data.revision,number:data.number});
    const f=data.inquiries[0]?.facts;
    const hint=f?.card?[f.destination_country,f.mode,f.category,f.pieces&&f.pieces+' 件',f.weight_kg&&f.weight_kg+' kg',f.volume_m3&&f.volume_m3+' m³'].filter(Boolean).join(' · '):'';
    output.textContent=(hint?'上次试算为 '+hint+'。':'')+'请粘贴完整的新要求。系统不长期保存客户询价原文。';
    field.disabled=button('send').disabled=false;
    field.focus();
  }catch(error){
    if(stamp!==generation)return;
    // Keep the invalid target unsubmitable while still allowing an explicit fresh start.
    output.textContent=error.message+' 请返回同票跟进核对，或点击「另开一票」。';
    field.readOnly=true;
    field.disabled=false;
    button('example').hidden=true;
    button('fresh').hidden=false;
  }
}
if(signedIn)openShipmentForm();
