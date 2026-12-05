import { NextRequest, NextResponse } from 'next/server';
import { applicationDefault,getApps,initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore,FieldValue } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { randomUUID } from 'node:crypto';
export const runtime='nodejs';
const app=()=>getApps()[0]??initializeApp({credential:applicationDefault(),projectId:'autoridadpolitica',storageBucket:'autoridadpolitica.firebasestorage.app'});
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Authorization, Content-Type','Access-Control-Allow-Methods':'GET, POST, OPTIONS'};
const json=(x:unknown,status=200)=>NextResponse.json(x,{status,headers});
export function OPTIONS(){return new NextResponse(null,{status:204,headers});}
async function scope(req:NextRequest,clienteId:string,campanaId:string){
 if(!/^[\w-]{1,150}$/.test(clienteId)||!/^[\w-]{1,150}$/.test(campanaId))throw Error('Campaña inválida');
 const token=await getAuth(app()).verifyIdToken((req.headers.get('authorization')||'').replace(/^Bearer /,''),true);
 const db=getFirestore(app()),u=await db.doc('usuarios/'+token.uid).get(),client=await db.doc('clientes/'+clienteId).get(),base=db.collection('clientes').doc(clienteId).collection('campanas').doc(campanaId);
 if(!token.email_verified||!u.exists||u.get('estado')==='inactivo'||u.get('clienteId')!==clienteId||!client.exists||client.get('estado')==='inactivo'||client.get('planActivo')===false||!(await base.get()).exists)throw Error('Acceso denegado');
 const owner=u.get('rol')==='cliente_admin';
 if(!owner&&(u.get('rol')!=='red_usuario'||u.get('campanaId')!==campanaId||!(await base.collection('emisoresMensajeria').doc(token.uid).get()).get('activo')))throw Error('Sin permiso de envío');
 const nodes=(await base.collection('nodos').get()).docs;
 const root=nodes.find(n=>n.id===u.get('nodoId')&&n.get('uid')===token.uid&&n.get('estado')!=='inactivo');
 if(!owner&&!root)throw Error('Nodo no autorizado');
 const byId=new Map(nodes.map(n=>[n.id,n]));
 const eligible=nodes.filter(n=>{if(n.get('estado')==='inactivo'||!n.get('uid')||n.get('uid')===token.uid)return false;if(owner)return true;let id=String(n.get('padreId')||'');const seen=new Set<string>([n.id]);while(id&&!seen.has(id)){if(id===root!.id)return true;seen.add(id);const parent=byId.get(id);if(!parent||parent.get('estado')==='inactivo')return false;id=String(parent.get('padreId')||'');}return false;}).map(n=>({uid:String(n.get('uid')),nombre:[n.get('nombre'),n.get('apellido')].filter(Boolean).join(' '),ciudad:String(n.get('ciudad')||n.get('municipio')||'Sin municipio').trim().toUpperCase(),departamento:String(n.get('departamento')||'Sin departamento').trim().toUpperCase()}));
 return {db,base,uid:token.uid,owner,eligible,nombre:[u.get('nombre'),u.get('apellido')].filter(Boolean).join(' ')||token.email||'Líder'};
}
export async function GET(req:NextRequest){try{const c=await scope(req,req.nextUrl.searchParams.get('clienteId')||'',req.nextUrl.searchParams.get('campanaId')||'');const q=c.owner?c.base.collection('mensajesEnviados'):c.base.collection('mensajesEnviados').where('autorUid','==',c.uid);const snap=await q.get();return json({eligible:c.eligible.sort((a,b)=>a.nombre.localeCompare(b.nombre,'es')),history:snap.docs.map(d=>({id:d.id,...d.data(),fecha:d.get('fecha')?.toMillis?.()||0})).sort((a,b)=>b.fecha-a.fecha).slice(0,100)});}catch(e){return json({error:e instanceof Error?e.message:'Error'},403);}}
export async function POST(req:NextRequest){try{
 const f=await req.formData(),c=await scope(req,String(f.get('clienteId')||''),String(f.get('campanaId')||''));
 const title=String(f.get('title')||'').trim(),body=String(f.get('body')||'').trim();
 if(!title||title.length>60||!body||body.length>240)return json({error:'Título máximo 60 y mensaje máximo 240 caracteres'},400);
 const requested=JSON.parse(String(f.get('recipients')||'[]'));if(!Array.isArray(requested)||!requested.length||requested.some(x=>typeof x!=='string'))return json({error:'Selecciona destinatarios'},400);
 const allowed=new Set(c.eligible.map(x=>x.uid)),uids=[...new Set<string>(requested)];if(uids.some(x=>!allowed.has(x)))return json({error:'Destinatario fuera de tu red'},403);
 const copiaRemitente=f.get('copySelf')==='true';if(copiaRemitente)uids.push(c.uid);
 if(uids.length>20000)return json({error:'Máximo 20000 destinatarios por envío'},400);
 const key=process.env.ONESIGNAL_REST_API_KEY;if(!key)return json({error:'Falta configurar el secreto OneSignal en el servidor'},503);
 const record=c.base.collection('mensajesEnviados').doc(),file=f.get('image');let image='';
 if(file instanceof File){if(file.type!=='image/jpeg'||!file.size||file.size>500*1024)return json({error:'Imagen JPEG máximo 500 KB'},400);const bytes=Buffer.from(await file.arrayBuffer());if(bytes[0]!==255||bytes[1]!==216)return json({error:'Imagen inválida'},400);const bucket=getStorage(app()).bucket(),path='mensajeria/'+record.id+'.jpg',token=randomUUID();await bucket.file(path).save(bytes,{resumable:false,metadata:{contentType:'image/jpeg',metadata:{firebaseStorageDownloadTokens:token}}});image='https://firebasestorage.googleapis.com/v0/b/'+bucket.name+'/o/'+encodeURIComponent(path)+'?alt=media&token='+token;}
 const data={title,body,image,autorUid:c.uid,autorNombre:c.nombre,fecha:FieldValue.serverTimestamp(),destinatarios:uids.length,copiaRemitente,estado:'pendiente'};
 await record.set(data);
 for(let i=0;i<uids.length;i+=400){const batch=c.db.batch();for(const uid of uids.slice(i,i+400))batch.set(c.db.collection('usuarios').doc(uid).collection('mensajesRecibidos').doc(record.id),{...data,leida:false});await batch.commit();}
 try{const res=await fetch('https://api.onesignal.com/notifications',{method:'POST',headers:{Authorization:'Key '+key,'Content-Type':'application/json'},body:JSON.stringify({app_id:'e7398ad1-d700-4fb1-ba0e-80c2fdb68ea8',target_channel:'push',include_aliases:{external_id:uids},headings:{en:title,es:title},contents:{en:body,es:body},...(image?{big_picture:image,ios_attachments:{image}}:{}),data:{messageId:record.id},idempotency_key:randomUUID()})});const result=await res.json();if(!res.ok||!result.id)throw Error('OneSignal no confirmó el envío');await record.update({estado:'enviado',oneSignalId:result.id});return json({ok:true,id:record.id});}catch{await record.update({estado:'error'});return json({error:'Mensaje registrado, pero OneSignal no confirmó el envío'},502);}
 }catch(e){return json({error:e instanceof Error?e.message:'Error'},400);}}
