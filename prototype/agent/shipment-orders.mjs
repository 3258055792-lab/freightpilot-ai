// Only the signed-in quote operator can open their file. Delivery reports
// stay in the existing watcher store, joined by the locked order and quote.
import {rateStore} from './rate-store-client.mjs';
import {checkWatch,newWatch,publicWatch,readWatchStore,reportsForView,staleReason,writeWatchStore} from './shipment-watch.mjs';

const billFor=id=>'DEMO-BR-'+id.split('-').at(-1);
const linkFor=(watch,order)=>watch.shipmentId===order.id && watch.shipmentQuote===order.number;

// Never revive an old pickup instruction after a hold, pickup, or data loss.
// Arrival ends a delay alert, but starts the destination free-time window.
export function currentAlert(watch,report){
  if(watch.status!=='active'||watch.failures||watch.missingSince||staleReason(watch,report)||report.kind!=='exception')return false;
  const snap=watch.snapshot;
  if(!snap)return false;
  if(report.key.startsWith('lfd:'))return !!snap.lastFreeDay&&report.key.startsWith('lfd:'+snap.lastFreeDay)
    &&snap.containers.some(box=>box.stage!=='PICKED_UP'&&box.stage!=='EMPTY_RETURN');
  if(report.key.startsWith('return:'))return report.key.startsWith('return:'+snap.emptyReturnBy)
    &&snap.containers.some(box=>box.stage==='PICKED_UP');
  if(report.key.startsWith('eta:'))return !snap.ata&&report.key.startsWith('eta:'+snap.eta+'@');
  if(report.key.startsWith('etd:'))return !snap.atd&&report.key.startsWith('etd:'+snap.etd+'@');
  if(report.key.startsWith('hold:'))return snap.holds.some(h=>!h.cleared);
  return !snap.ata;
}

function trackingView(detail,watcher,canWatch,demo){
  const {order,quotes}=detail;
  if(!order)return {};
  if(!canWatch)return {unavailable:'需要箱货监控权限才能查看或关联提单。'};
  if(!watcher)return {unavailable:'本次启动未开放箱货监控。'};
  if(quotes[0]?.route.mode!=='海运')return {unavailable:'当前仅支持海运提单监控。'};
  if(demo && quotes[0].source.card!=='L3-SEA-LCL-BR')return {unavailable:'合成回放仅支持宁波至桑托斯的拼箱演示卡。'};
  try{
    const store=readWatchStore(watcher.file);
    const watch=store.watches.find(w=>linkFor(w,order));
    if(!watch)return {demoBill:demo?billFor(order.id):null};
    const reports=reportsForView([watch],store.reports.filter(r=>r.watchId===watch.id).reverse()).map(r=>({
      ...r,current:currentAlert(watch,r)
    }));
    return {watch:publicWatch(watch,reports,order.by),reports,synthetic:!!watch.synthetic,
      interrupted:!!(watch.failures||watch.missingSince)};
  }catch{
    return {unavailable:'监控记录暂时无法读取，订单保留。请检查监控服务。'};
  }
}

// Serialize with the watcher's own ticks. An order and its quote are immutable
// once created. One atomic watch-file replacement publishes the entire link.
async function bind(detail,input,{watcher,demo,user}){
  const {order,quotes}=detail;
  if(!order)return '需先登记客户确认并下单。';
  if(input.shipped!==true || input.number!==order.number)return '请核对已发货的订单和报价单号。';
  const state=trackingView(detail,watcher,true,demo);
  if(state.unavailable)return state.unavailable;
  if(typeof input.bill!=='string'||!input.bill.trim())return '请提供提单号。';
  const bill=input.bill.trim().toUpperCase();
  if(demo && bill!==billFor(order.id))return '合成回放仅限本票生成的演示提单。';
  return watcher.run(async store=>{
    const existing=store.watches.find(w=>linkFor(w,order));
    if(existing)return existing.bill===bill?null:'这票已关联其他提单，不能覆盖。';
    if(store.watches.some(w=>w.bill===bill&&w.shipmentId))return '提单已关联其他订单。';
    const customer=quotes[0].customer;
    let watch;
    if(demo){
      if(store.watches.some(w=>w.bill===bill))return '演示提单号已被占用，请核对。';
      watch=newWatch({bill,customer,by:user});
      watch.synthetic=true;
      demo.startShipment(bill,watch.createdAt);
      await checkWatch(store,watch,demo);
      if(!watch.snapshot)return '合成回放暂不可用，尚未绑定。';
      store.watches.push(watch);
    }else{
      // Never initiate a carrier call, or silently claim someone else's watch.
      watch=store.watches.find(w=>w.bill===bill&&w.by===user&&w.status==='active');
      if(!watch?.snapshot||watch.failures||watch.missingSince||watch.customer!==customer)
        return '请核实本人名下已查到且客户名称相同的在监控提单。';
    }
    watch.shipmentId=order.id;
    watch.shipmentQuote=order.number;
    writeWatchStore(watcher.file,store);
    return null;
  });
}

export async function handleShipment(req,ctx,json){
  const {path,user,who,rateDb,watcher,origin,payload,demo}=ctx;
  if(!user)return json(401,{error:'请先登录'});
  const canWatch=who.role==='admin'||who.perms.includes('watch');
  const target=/^\/shipments(?:\/(FP-\d{8}-[0-9A-F]{10})(?:\/(order|watch))?)?$/.exec(path);
  if(!target)return json(404,{error:'找不到这票询价'});
  const [,id,action]=target;
  if(req.method!==(action?'POST':'GET'))return json(405,{error:'请求无效'});
  if(action==='watch'&&!canWatch)return json(403,{error:'请先取得箱货监控权限。'});
  const input=action?await payload(req,origin,2000):null;
  if(action){
    const allowed=action==='order'?['number','confirmation','confirmed']:['number','shipped','bill'];
    if(!input||typeof input!=='object'||Object.keys(input).some(k=>!allowed.includes(k)))
      return json(400,{error:'请仅提交本步的确认信息，不能改写金额、身份或审批。'});
  }
  if(action==='order'){
    const reply=await rateStore({op:'shipment_order',id,by:user,...input},rateDb);
    if(reply.http_status!==200)return json(reply.http_status,reply.body);
  }
  const result=await rateStore({op:'shipments',by:user,...(id?{id}:{})},rateDb);
  if(result.http_status!==200)return json(result.http_status,result.body);
  const detail=result.body;
  if(!id){
    if(watcher&&canWatch){
      try{
        const links=new Map(readWatchStore(watcher.file).watches.filter(w=>w.shipmentId).map(w=>[w.shipmentId,w]));
        for(const item of detail.items){
          const watch=links.get(item.id);
          if(item.ordered&&watch&&linkFor(watch,item))item.tracking={bill:watch.bill,status:watch.status};
        }
      }catch{detail.warning='暂时无法读取提单监控状态。';}
    }
    return json(200,detail);
  }
  if(action==='watch'){
    const conflict=await bind(detail,input,ctx);
    if(conflict)return json(409,{error:conflict});
  }
  return json(200,{...detail,...trackingView(detail,watcher,canWatch,demo)});
}
