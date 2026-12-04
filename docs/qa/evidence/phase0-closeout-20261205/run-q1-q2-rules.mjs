const R=process.argv[2];
const {extract}=await import(R+'/frontend/workbench/dist/core.js');
const {shipmentQuantityFollowup}=await import(R+'/prototype/agent/base-freight-inquiry.mjs');
const {readDocumentRoute}=await import(R+'/prototype/agent/document-route.mjs');
const base='中国海运至巴西，30 箱塑料收纳盒，整票总体积 3 m³，总毛重 400 kg。不加保险或额外包装，请用美元估算基础海运费。';
const cases={
 bound:base.replace('整票总体积 3 m³','整票总体积最多 3 m³，实测待补'),
 filled:base,
 net:base.replace('总毛重 400 kg','只给净重 400 kg'),
};
const out={};
for(const [k,t] of Object.entries(cases)){const ex=extract(t);const doc=readDocumentRoute(t);const f=shipmentQuantityFollowup(t,{fields:ex.fields,provisionalFields:ex.provisionalFields||[]},doc);out[k]={volume:ex.fields.volume,weight:ex.fields.weight,followup:f?.reason??null};}
const two='País de destino\tBrasil\nModal de transporte\tmarítimo';
out.two_column=readDocumentRoute(two);
console.log(JSON.stringify(out,null,1));
