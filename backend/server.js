import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import crypto from 'node:crypto';
import https from 'node:https';
import {
  NfseClient, EmitirNotaError, buildDpsFromJson,
  emitirNfse, consultarNfse, gzipBase64, gunzipBase64,
  signEnveloped, extrairErros, loadPfxFromBuffer
} from '@useinvio/nfse-sdk';
import {buildDanfsePdf} from './danfse.js';
import webpush from 'web-push';

const app = express();
const PORT = process.env.PORT || 8080;
const MODE = process.env.NFSE_MODE || 'restrita'; // restrita | producao
const ALLOW_PRODUCTION = process.env.ALLOW_PRODUCTION === 'true';
const PFX_PATH = process.env.NFSE_PFX_PATH || '/secrets/ecnpj.pfx';
const PFX_PASSWORD = process.env.NFSE_PFX_PASSWORD || '';
const API_KEY = process.env.APP_API_KEY || '';
const GMAIL_CLIENT_ID = process.env.GMAIL_CLIENT_ID || '';
const GMAIL_CLIENT_SECRET = process.env.GMAIL_CLIENT_SECRET || '';
const GMAIL_REFRESH_TOKEN = process.env.GMAIL_REFRESH_TOKEN || '';
const GMAIL_ACCOUNT = process.env.GMAIL_ACCOUNT || 'intensiva@intensivaneonatal.com';
const VAPID_PUBLIC_KEY = String(process.env.VAPID_PUBLIC_KEY || '').trim();
const VAPID_PRIVATE_KEY = String(process.env.VAPID_PRIVATE_KEY || '').trim();
const GOOGLE_CLOUD_PROJECT = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || 'intensiva--nf';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(x=>x.trim()).filter(Boolean);

const profiles = JSON.parse(fs.readFileSync(new URL('./profiles.json', import.meta.url), 'utf8'));

app.use(express.json({limit:'1mb'}));
app.use(cors({
  origin(origin, cb) {
    if (!origin || !ALLOWED_ORIGINS.length || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    return cb(new Error('Origem não autorizada.'));
  }
}));

function requireKey(req,res,next){
  if (!API_KEY) return res.status(503).json({error:'APP_API_KEY não configurada no servidor.'});
  const got = req.get('x-intensiva-key') || '';
  const a = Buffer.from(got), b = Buffer.from(API_KEY);
  if (a.length !== b.length || !crypto.timingSafeEqual(a,b))
    return res.status(401).json({error:'Chave do aplicativo inválida.'});
  next();
}

function money(v){ return Math.round((Number(v||0)+Number.EPSILON)*100)/100; }
function fixed(v, n=2){ return Number(v||0).toFixed(n); }
function escapeXml(value=''){return String(value).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;')}

let gmailTokenCache = {accessToken:'', expiresAt:0};
let cloudTokenCache = {accessToken:'', expiresAt:0};
async function cloudAccessToken(){
  if (cloudTokenCache.accessToken && Date.now() < cloudTokenCache.expiresAt - 60000) return cloudTokenCache.accessToken;
  const response = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',{headers:{'Metadata-Flavor':'Google'}});
  if (!response.ok) throw new Error('Não foi possível autenticar o histórico na nuvem.');
  const data = await response.json();
  cloudTokenCache={accessToken:data.access_token,expiresAt:Date.now()+Number(data.expires_in||3600)*1000};
  return cloudTokenCache.accessToken;
}
function orderDocumentUrl(id){return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(GOOGLE_CLOUD_PROJECT)}/databases/(default)/documents/gmailOrders/${encodeURIComponent(id)}`}
function firestoreDocumentUrl(collection,id){return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(GOOGLE_CLOUD_PROJECT)}/databases/(default)/documents/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`}
async function firestoreJson(collection,id){const token=await cloudAccessToken(),response=await fetch(firestoreDocumentUrl(collection,id),{headers:{authorization:`Bearer ${token}`}});if(response.status===404)return null;const data=await response.json();if(!response.ok)throw new Error(data?.error?.message||'Falha ao consultar dados na nuvem.');try{return JSON.parse(data.fields?.data?.stringValue||'null')}catch{return null}}
async function saveFirestoreJson(collection,id,value){const token=await cloudAccessToken(),response=await fetch(firestoreDocumentUrl(collection,id),{method:'PATCH',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({fields:{data:{stringValue:JSON.stringify(value)}}})});const data=await response.json();if(!response.ok)throw new Error(data?.error?.message||'Falha ao salvar dados na nuvem.');return value}
async function listFirestoreJson(collection){const token=await cloudAccessToken(),response=await fetch(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(GOOGLE_CLOUD_PROJECT)}/databases/(default)/documents/${encodeURIComponent(collection)}?pageSize=100`,{headers:{authorization:`Bearer ${token}`}});const data=await response.json();if(!response.ok)throw new Error(data?.error?.message||'Falha ao consultar dados na nuvem.');return (data.documents||[]).map(doc=>{try{return JSON.parse(doc.fields?.data?.stringValue||'null')}catch{return null}}).filter(Boolean)}
function xmlIssueDate(xml=''){
  const value=String(xml).match(/<(?:\w+:)?(?:dhProc|dhEmi)>\s*([^<]+)\s*<\//i)?.[1];
  if(!value)return '';
  const date=new Date(value);
  return Number.isNaN(date.getTime())?'':date.toISOString();
}
function xmlNfseNumber(xml=''){
  return String(xml).match(/<(?:\w+:)?nNFSe>\s*(\d+)\s*<\//i)?.[1]||'';
}
function xmlNfseAccessKey(xml=''){
  return String(xml).match(/<(?:\w+:)?infNFSe\b[^>]*\bId=["']NFS(\d{50})["']/i)?.[1]
    ||String(xml).match(/<(?:\w+:)?chNFSe>\s*(\d{50})\s*<\//i)?.[1]||'';
}
async function orderStatus(id){
  const token=await cloudAccessToken(),response=await fetch(orderDocumentUrl(id),{headers:{authorization:`Bearer ${token}`}});
  if(response.status===404)return {status:'novo'};
  const data=await response.json();if(!response.ok)throw new Error(data?.error?.message||'Falha ao consultar o histórico.');
  try{
    const history=JSON.parse(data.fields?.data?.stringValue||'{}');
    if(!history.issuedAt&&history.nfseXml)history.issuedAt=xmlIssueDate(history.nfseXml);
    if(!history.nfseNumber)history.nfseNumber=xmlNfseNumber(history.replacementNfseXml||history.nfseXml||'');
    if(!String(history.accessKey||'').replace(/\D/g,'')&&history.nfseXml)history.accessKey=xmlNfseAccessKey(history.nfseXml);
    if(!String(history.replacementAccessKey||'').replace(/\D/g,'')&&history.replacementNfseXml)history.replacementAccessKey=xmlNfseAccessKey(history.replacementNfseXml);
    if(['novo','em_uso'].includes(history.status)){
      if(history.substitutedAt||history.replacementAccessKey)history.status='substituida';
      else if(history.cancelledAt||history.cancellationEventXml)history.status='cancelada';
      else if(history.sentAt)history.status='enviado';
      else if(history.issuedAt||history.accessKey||history.nfseXml)history.status='homologado';
    }
    return history;
  }catch{return {status:'novo'}}
}
async function saveOrderStatus(id,patch){
  const current=await orderStatus(id),now=new Date().toISOString(),dates={};
  const finalStates=new Set(['homologado','emitida','nf_gerada','enviado','cancelada','substituida']);
  const isExplicitReissue=current.status==='cancelada'&&patch.status==='emitida'&&String(patch.accessKey||'').replace(/\D/g,'').length===50&&String(patch.accessKey||'').replace(/\D/g,'')!==String(current.accessKey||'').replace(/\D/g,'');
  const protectedStatus=finalStates.has(current.status)&&(['em_uso','nf_gerada'].includes(patch.status)||(current.status==='cancelada'&&patch.status!=='cancelada'&&patch.reissue!==true&&!isExplicitReissue));
  const safePatch=protectedStatus?{...patch,status:current.status}:patch;
  delete safePatch.reissue;
  if(isExplicitReissue){
    const previousKey=String(current.accessKey||'').replace(/\D/g,'');
    const deliveryHistory=Array.isArray(current.deliveryHistory)?current.deliveryHistory.map(item=>({...item})):[];
    if(current.sentAt&&previousKey.length===50&&!deliveryHistory.some(item=>String(item.accessKey||'').replace(/\D/g,'')===previousKey)){
      deliveryHistory.push({accessKey:previousKey,sentAt:current.sentAt,gmailSentMessageId:current.gmailSentMessageId||'',sentRecipients:current.sentRecipients||[],driveArchive:current.driveArchive||null,fileBaseName:current.fileBaseName||''});
    }
    safePatch.deliveryHistory=deliveryHistory;
    safePatch.sentAt='';
    safePatch.sentAccessKey='';
    safePatch.gmailSentMessageId='';
    safePatch.sentRecipients=[];
    safePatch.driveArchive=null;
    safePatch.driveArchiveAccessKey='';
    safePatch.fileBaseName='';
    dates.issuedAt=xmlIssueDate(safePatch.nfseXml)||now;
  }
  if(safePatch.status==='em_uso'&&!current.preparedAt)dates.preparedAt=now;
  if(safePatch.status==='homologado'&&!current.issuedAt)dates.issuedAt=xmlIssueDate(safePatch.nfseXml)||now;
  if(safePatch.status==='emitida'&&current.status==='homologado'){
    safePatch.homologationAccessKey=current.accessKey||'';
    safePatch.homologationNfseXml=current.nfseXml||'';
    safePatch.homologationIssuedAt=current.issuedAt||'';
    dates.issuedAt=xmlIssueDate(safePatch.nfseXml)||now;
  }else if(safePatch.status==='emitida'&&!current.issuedAt)dates.issuedAt=xmlIssueDate(safePatch.nfseXml)||now;
  if(patch.status==='nf_gerada'&&!current.danfseGeneratedAt)dates.danfseGeneratedAt=now;
  if(safePatch.status==='enviado'&&!current.sentAt)dates.sentAt=now;
  if(safePatch.status==='cancelada'&&!current.cancelledAt)dates.cancelledAt=now;
  if(safePatch.status==='substituida'&&!current.substitutedAt)dates.substitutedAt=now;
  const next={...current,...safePatch,...dates,gmailMessageId:id,updatedAt:now};
  const nfseNumber=xmlNfseNumber(next.replacementNfseXml||next.nfseXml||'');
  if(nfseNumber)next.nfseNumber=nfseNumber;
  const token=await cloudAccessToken(),response=await fetch(orderDocumentUrl(id),{method:'PATCH',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({fields:{data:{stringValue:JSON.stringify(next)}}})});
  const data=await response.json();if(!response.ok)throw new Error(data?.error?.message||'Falha ao salvar o histórico.');return next;
}
function gmailConfigured(){ return Boolean(GMAIL_CLIENT_ID && GMAIL_CLIENT_SECRET && GMAIL_REFRESH_TOKEN); }
async function gmailAccessToken(){
  if (!gmailConfigured()) throw new Error('Integração com o Gmail ainda não configurada.');
  if (gmailTokenCache.accessToken && Date.now() < gmailTokenCache.expiresAt - 60000)
    return gmailTokenCache.accessToken;
  const form = new URLSearchParams({
    client_id:GMAIL_CLIENT_ID,
    client_secret:GMAIL_CLIENT_SECRET,
    refresh_token:GMAIL_REFRESH_TOKEN,
    grant_type:'refresh_token'
  });
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method:'POST', headers:{'content-type':'application/x-www-form-urlencoded'}, body:form
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error_description || data.error || 'Não foi possível renovar o acesso ao Gmail.');
  gmailTokenCache = {accessToken:data.access_token, expiresAt:Date.now() + Number(data.expires_in || 3600)*1000};
  return gmailTokenCache.accessToken;
}
async function gmailApi(path){
  const token = await gmailAccessToken();
  const response = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me${path}`, {
    headers:{authorization:`Bearer ${token}`}
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error?.message || 'Falha ao consultar o Gmail.');
  return data;
}
async function googleApi(url,{method='GET',headers={},body}={}){
  const token=await gmailAccessToken(),response=await fetch(url,{method,headers:{authorization:'Bearer '+token,...headers},body});
  const text=await response.text();let data={};try{data=text?JSON.parse(text):{}}catch{data={raw:text}}
  if(!response.ok)throw new Error(data?.error?.message||'Falha na integração Google ('+response.status+').');
  return data;
}
function encodeBase64Url(value){return Buffer.from(value).toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')}
function headerSafe(value=''){return String(value).replace(/[\r\n]+/g,' ').trim()}
function requestedReplyRecipients(body='',from=''){
  const own=emailAddress(GMAIL_ACCOUNT),sender=emailAddress(from),lines=currentMessageText(body).split(/\n/),found=[];
  const add=value=>{const email=emailAddress(value).replace(/[>,;.)]+$/,'');if(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)&&email!==own&&!found.includes(email))found.push(email)};
  let invitation=0;
  for(const line of lines){
    const context=/(?:enviar|encaminhar|responder|retornar|mandar|remeter|destinat[aá]ri|e-?mail|c[oó]pia|\bcc\b)/i.test(line);
    invitation=context?3:Math.max(0,invitation-1);
    const emails=line.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)||[];
    if(context||invitation>0)emails.forEach(add);
  }
  if(!found.length&&sender)add(sender);
  return found.slice(0,10);
}
function replySubject(subject=''){const clean=headerSafe(subject||'NFS-e');return /^re:/i.test(clean)?clean:'Re: '+clean}
function mimeHeader(value=''){return '=?UTF-8?B?'+Buffer.from(headerSafe(value)).toString('base64')+'?='}
function replyBody(chave=''){
  return 'Prezados,\r\n\r\nSegue, em anexo, a NFS-e emitida e seu respectivo XML autorizado.\r\n\r\nChave de acesso: '+chave+'\r\n\r\nAtenciosamente,\r\nIntensiva Cuidados Críticos Neonatais Ltda.';
}
function safeAttachmentBase(value='',fallback='NFS-e'){
  const clean=String(value||fallback||'').normalize('NFKC').replace(/[<>:"/\\|?*\x00-\x1f]/g,'-').replace(/\s+/g,' ').replace(/[. ]+$/g,'').trim();
  if(!clean||clean.length>120)throw new Error('O nome dos arquivos deve ter entre 1 e 120 caracteres.');
  return clean;
}
function multipartReply({to,subject,text,pdf,xml,fileBaseName,messageId,references}){
  const boundary='intensiva_'+crypto.randomBytes(12).toString('hex'),headers=[
    'From: '+headerSafe(GMAIL_ACCOUNT),'To: '+to.map(headerSafe).join(', '),'Subject: '+mimeHeader(subject),
    ...(messageId?['In-Reply-To: '+headerSafe(messageId),'References: '+headerSafe([references,messageId].filter(Boolean).join(' '))]:[]),
    'MIME-Version: 1.0','Content-Type: multipart/mixed; boundary="'+boundary+'"','',
    '--'+boundary,'Content-Type: text/plain; charset="UTF-8"','Content-Transfer-Encoding: base64','',Buffer.from(text).toString('base64'),'',
    '--'+boundary,'Content-Type: application/pdf','Content-Disposition: attachment; filename="'+fileBaseName+'.pdf"','Content-Transfer-Encoding: base64','',pdf.toString('base64'),'',
    '--'+boundary,'Content-Type: application/xml; charset="UTF-8"','Content-Disposition: attachment; filename="'+fileBaseName+'.xml"','Content-Transfer-Encoding: base64','',Buffer.from(xml).toString('base64'),'',
    '--'+boundary+'--',''
  ];
  return headers.join('\r\n');
}
async function driveFolder(name,parentId=''){
  const escaped=String(name).replace(/'/g,"\\'");
  const q=["name='"+escaped+"'","mimeType='application/vnd.google-apps.folder'","trashed=false",...(parentId?["'"+parentId+"' in parents"]:[])].join(' and ');
  const listed=await googleApi('https://www.googleapis.com/drive/v3/files?'+new URLSearchParams({q,fields:'files(id,name)',spaces:'drive'}));
  if(listed.files?.[0])return listed.files[0].id;
  const created=await googleApi('https://www.googleapis.com/drive/v3/files?fields=id',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name,mimeType:'application/vnd.google-apps.folder',...(parentId?{parents:[parentId]}:{})})});
  return created.id;
}
async function driveUpload(name,mimeType,content,parentId){
  const boundary='drive_'+crypto.randomBytes(12).toString('hex'),meta=JSON.stringify({name,parents:[parentId]}),buffer=Buffer.isBuffer(content)?content:Buffer.from(content);
  const body=Buffer.concat([Buffer.from('--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+meta+'\r\n--'+boundary+'\r\nContent-Type: '+mimeType+'\r\n\r\n'),buffer,Buffer.from('\r\n--'+boundary+'--')]);
  return googleApi('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink',{method:'POST',headers:{'content-type':'multipart/related; boundary='+boundary},body});
}
function normalizedDrivePath(value='Intensiva NFS-e'){
  const parts=String(value||'').split(/[\\/]+/).map(x=>x.trim()).filter(Boolean);
  if(!parts.length||parts.length>8)throw new Error('Informe uma pasta-base do Drive com até 8 níveis.');
  if(parts.some(x=>x==='.'||x==='..'||x.length>100||/[\x00-\x1f]/.test(x)))throw new Error('O caminho informado contém um nome de pasta inválido.');
  return parts.join('/');
}
async function ensureDrivePath(value){
  const path=normalizedDrivePath(value);let parentId='';
  try{for(const name of path.split('/'))parentId=await driveFolder(name,parentId)}
  catch(e){throw new Error('Não foi possível acessar ou criar a pasta-base no Google Drive: '+e.message)}
  return{path,folderId:parentId};
}
async function archiveInvoice(chave,xml,pdf,issuedAt='',basePath='Intensiva NFS-e',fileBaseName=''){
  const base=await ensureDrivePath(basePath),date=new Date(issuedAt||Date.now()),year=String(date.getFullYear()),month=String(date.getMonth()+1).padStart(2,'0'),yearId=await driveFolder(year,base.folderId),monthId=await driveFolder(month,yearId);
  const fileBase=safeAttachmentBase(fileBaseName,'NFS-e-'+chave),pdfFile=await driveUpload(fileBase+'.pdf','application/pdf',pdf,monthId),xmlFile=await driveUpload(fileBase+'.xml','application/xml',xml,monthId);
  return{basePath:base.path,fileBaseName:fileBase,folderId:monthId,pdfFileId:pdfFile.id,xmlFileId:xmlFile.id,archivedAt:new Date().toISOString()};
}
function decodeBase64Url(value=''){
  const normalized = value.replace(/-/g,'+').replace(/_/g,'/');
  return Buffer.from(normalized, 'base64');
}
function messageHeaders(payload){
  return Object.fromEntries((payload?.headers || []).map(h=>[String(h.name).toLowerCase(), h.value]));
}
function collectMessageParts(part, result){
  if (!part) return;
  const mime = String(part.mimeType || '').toLowerCase();
  const filename = String(part.filename || '').trim();
  if (mime === 'text/plain' && part.body?.data) result.plain.push(decodeBase64Url(part.body.data).toString('utf8'));
  if (mime === 'text/html' && part.body?.data) result.html.push(decodeBase64Url(part.body.data).toString('utf8'));
  if (filename && (mime === 'application/pdf' || filename.toLowerCase().endsWith('.pdf')))
    result.pdfs.push({filename, attachmentId:part.body?.attachmentId, inlineData:part.body?.data});
  for (const child of part.parts || []) collectMessageParts(child, result);
}
function htmlToText(html=''){
  return html.replace(/<style[\s\S]*?<\/style>/gi,' ').replace(/<script[\s\S]*?<\/script>/gi,' ')
    .replace(/<br\s*\/?>/gi,'\n').replace(/<\/p>/gi,'\n').replace(/<[^>]+>/g,' ')
    .replace(/&nbsp;/gi,' ').replace(/&amp;/gi,'&').replace(/&lt;/gi,'<').replace(/&gt;/gi,'>')
    .replace(/[ \t]+/g,' ').replace(/Neonata[\s\u200B\u00AD]*l\b/gi,'Neonatal').replace(/\n\s*\n\s*\n/g,'\n\n').trim();
}

function emailAddress(value=''){
  const match = String(value).toLowerCase().match(/<([^>]+)>/);
  return (match?.[1] || String(value)).trim().replace(/^['"]|['"]$/g,'');
}
function currentMessageText(body=''){
  const text=String(body).replace(/\r/g,'');
  const quotedMarkers=[
    /\n\s*-{2,}\s*(?:mensagem original|original message)\s*-{2,}/i,
    /\n\s*(?:de|from):\s*[^\n]+/i,
    /\n\s*(?:em|on)\s+[^\n]{3,160}\s+(?:escreveu|wrote):\s*/i,
    /\n\s*>+\s*(?:de|from|em|on):?/i
  ];
  let end=text.length;
  for(const marker of quotedMarkers){const match=marker.exec(text);if(match&&match.index<end)end=match.index;}
  return text.slice(0,end).trim();
}
function extractSendDeadline(text=''){
  const match=String(text).match(/(?:deve\s+ser\s+entregu[ea]|entregar|emitir|enviar|encaminhar)[^\n]{0,120}?(?:at[eé]\s+(?:o\s+)?dia|at[eé]|dia)\s*(\d{2}\/\d{2}\/\d{4})(?:\s*(?:[àa]s?)\s*(\d{1,2})(?:[:h](\d{2}))?h?)?/i);
  if(!match)return'';return `${match[1]}${match[2]?` às ${String(match[2]).padStart(2,'0')}${match[3]?':'+match[3]:''}h`:''}`;
}
function gmailOrderAssessment({from='',subject='',body='',pdfs=[]}){
  const sender = emailAddress(from), freshBody=currentMessageText(body), text = freshBody.toLowerCase();
  const known = sender === 'repassemedico.hsi@redesc.org.br' ? {hospital:'HSI',senderLabel:'HSI'}
    : sender === 'servicosmedicos@hsan.com.br' ? {hospital:'HSA',senderLabel:'HSA'} : null;
  if (!known) return {eligible:false,hospital:'',senderLabel:sender || from,reason:'Remetente não cadastrado'};
  const definitive = known.hospital === 'HSI'
    ? /(aten[cç][aã]o.+descri[cç][aã]o|recibo\/demonstrativo|valores? para emiss[aã]o de nota fiscal|solicitamos? (?:o )?envio de nota)/s.test(text)
    : /(emitir nota fiscal|emiss[aã]o (?:da |de )?(?:nota fiscal|nf)|descri[cç][aã]o abaixo|valor total da nf|servi[cç]os m[eé]dicos prestados)/s.test(text);
  const productionPdfs=pdfs.filter(pdf=>/reportcate/i.test(String(pdf.filename)));
  const hasRequiredReports = known.hospital !== 'HSI' || productionPdfs.length > 0;
  const gross=(freshBody.match(/(?:VALOR\s+TOTAL\s+DA\s+NF|Total Bruto|Valor Repasse|Total Repasse|\bTotal)\s*:?(?:\s*R\$)?\s*([\d.]+,\d{2})/i)||[])[1]||'';
  const dueDate=(freshBody.match(/(?:VENCIMENTO|pagamento\s+programado\s+para)\s*#?\s*(\d{2}\/\d{2}\/\d{4})/i)||[])[1]||'';
  const sendDeadline=extractSendDeadline(freshBody);
  return {
    eligible:definitive && hasRequiredReports,
    ...known,
    freshBody,
    summaryGross:gross,
    dueDate,
    sendDeadline,
    productionPdfCount:productionPdfs.length,
    reason:!definitive?'Texto novo sem dados definitivos':!hasRequiredReports?'HSI sem relatório de produção reportCATE anexado à mensagem':''
  };
}
function brDateToIso(value=''){
  const match=String(value).match(/(\d{2})\/(\d{2})\/(\d{4})/);
  return match?`${match[3]}-${match[2]}-${match[1]}`:'';
}
function paymentCodesFromText(text=''){
  const source=String(text),near=[...source.matchAll(/(?:linha\s+digit[aá]vel|c[oó]digo\s+de\s+barras)[\s:.-]*([\d.\s-]{44,90})/gi)].map(match=>match[1]);
  const broad=[...source.matchAll(/(?:\d[.\s-]*){44,48}/g)].map(match=>match[0]);
  return [...new Set([...near,...broad].map(value=>value.replace(/\D/g,'')).filter(value=>[44,47,48].includes(value.length)))];
}
function preferredPaymentCode(codes=[]){return [...codes].sort((a,b)=>({48:3,47:2,44:1}[b.length]||0)-({48:3,47:2,44:1}[a.length]||0))[0]||''}
function isPaymentGuide(_filename='',text=''){return paymentCodesFromText(text).length>0}
function paymentGuideLabel(filename='',text=''){
  const source=`${filename}\n${text}`,labels=[];
  if(/(?:contrib(?:ui[cç][aã]o)?\s+previdenci[aá]ria[\s\S]{0,100}(?:empresa|empregador)|inss\s+patronal)/i.test(source))labels.push('INSS PATRONAL');
  if(/(?:\bIRRF\b|rendimento\s+do\s+trabalho\s+assalariado)/i.test(source))labels.push('IRRF');
  if(/\bIRPJ\b/i.test(source))labels.push('IRPJ');
  if(/\bCSLL\b/i.test(source))labels.push('CSLL');
  if(/\bCOFINS\b/i.test(source))labels.push('COFINS');
  if(/\bPIS(?:\/PASEP)?\b/i.test(source))labels.push('PIS');
  if(/\bFGTS\b/i.test(source))labels.push('FGTS');
  if(/\bISS(?:QN)?\b/i.test(source))labels.push('ISS');
  if(/\bINSS\b/i.test(source)&&!labels.includes('INSS PATRONAL'))labels.push('INSS');
  return [...new Set(labels)].join(' + ')||(/DCTFWeb/i.test(source)?'DCTFWEB':'DARF');
}
function paymentGuideComponents(text=''){
  const source=String(text),components=[];
  const add=(label,pattern)=>{const value=(source.match(pattern)||[])[1];if(value)components.push({label,value})};
  add('INSS PATRONAL',/(?:contrib(?:ui[cç][aã]o)?\s+previdenci[aá]ria[\s\S]{0,100}(?:empresa|empregador)|inss\s+patronal)[\s\S]{0,160}?([\d.]+,\d{2})/i);
  add('IRRF',/(?:\bIRRF\b|rendimento\s+do\s+trabalho\s+assalariado)[\s\S]{0,160}?([\d.]+,\d{2})/i);
  return components;
}
function gmailObligationAssessment({from='',subject='',body='',pdfs=[],history={}}){
  const sender=emailAddress(from),freshBody=currentMessageText(body),haystack=`${subject}\n${freshBody}`;
  if(!/@capitalcontadores\.com\.br$/i.test(sender))return{eligible:false};
  const payroll=/fechamento\s+(?:da\s+)?folha|documentos?\s+(?:da\s+)?folha/i.test(haystack);
  const taxes=/\bimpostos?\b|\bpis\b|\bcofins\b|\birpj\b|\bcsll\b|\binss\b|\birrf\b|\biss(?:qn)?\b|\bfgts\b|dctfweb|\bdarf\b/i.test(haystack);
  if(!payroll&&!taxes&&!history.pdfFiscalRecognized)return{eligible:false};
  const competence=(haystack.match(/(?:compet[eê]ncia\s*)?(0[1-9]|1[0-2])\/(20\d{2})/i)||[]);
  const dates=[...haystack.matchAll(/(?:vencimento\s*)?(\d{2}\/\d{2}\/\d{4})/gi)].map(x=>x[1]);
  const dueDate=dates.map(brDateToIso).filter(Boolean).sort()[0]||'';
  const noPayment=/(?:n[aã]o|sem)\s+(?:ter[aá]|haver[aá]|h[aá])?\s*(?:guia|imposto|tributo)|n[aã]o\s+ter[aá]\s+guia|n[aã]o\s+(?:h[aá]|existem?)\s+(?:impostos?|guias?)/i.test(haystack);
  const values=[...haystack.matchAll(/(?:R\$\s*)?([\d.]+,\d{2})/g)].map(x=>x[1]);
  const today=new Date().toISOString().slice(0,10),proofAttached=Boolean(history?.proofAttachedAt||history?.proofSentAt);
  const obligationStatus=proofAttached?'comprovado':noPayment?'sem_pagamento':dueDate&&dueDate<today?'vencido':'pendente';
  return{eligible:true,kind:'obligation',obligationType:payroll?'folha':'impostos',senderLabel:payroll?'Folha de pagamento':'Impostos',freshBody,competence:competence?`${competence[1]}/${competence[2]}`:'',dueDate,values,noPayment,obligationStatus,pdfCount:pdfs.length};
}
const fiscalPdfInFlight=new Map();
function fiscalGuideContent(text=''){
  const source=String(text).normalize('NFD').replace(/[\u0300-\u036f]/g,'');
  const fiscal=/\b(?:DARF|DCTFWEB|INSS|IRRF|IRPJ|CSLL|PIS|COFINS|ISS(?:QN)?|FGTS|DAS|tributos?|impostos?|taxas?)\b|arrecadacao de receitas federais|contribuicao previdenciaria/i.test(source);
  const guide=/documento de arrecadacao|guia de (?:recolhimento|pagamento|arrecadacao)|pagar (?:este documento )?ate|data de vencimento|valor total do documento/i.test(source);
  return fiscal && (paymentCodesFromText(text).length>0 || (guide && /\d{2}\/\d{2}\/\d{4}/.test(source) && /\d[\d.]*,\d{2}/.test(source)));
}
async function assessFiscalMessage(id,params){
  const direct=gmailObligationAssessment(params);
  if(direct.eligible||!/@capitalcontadores\.com\.br$/i.test(emailAddress(params.from))||!params.pdfs?.length)return direct;
  let cached=await firestoreJson('fiscalPdfRecognition',id);
  if(!cached||cached.version!==1){
    if(!fiscalPdfInFlight.has(id)){
      const job=(async()=>{
        const pdfs=params.pdfs.every(p=>p.data)?params.pdfs:(await gmailFullMessage(id,true)).pdfs;
        let matched=false,failed=false;
        for(const pdf of pdfs){
          if(!pdf.data){failed=true;continue;}
          try{const text=await pdfBufferText(decodeBase64Url(pdf.data));if(!text.trim())failed=true;if(fiscalGuideContent(text)){matched=true;break;}}
          catch(e){failed=true;console.warn('Fiscal PDF:',e.message);}
        }
        const result={version:1,matched};
        if(matched||!failed)await saveFirestoreJson('fiscalPdfRecognition',id,result);
        return result;
      })();
      fiscalPdfInFlight.set(id,job);
    }
    const job=fiscalPdfInFlight.get(id);
    try{cached=await job;}finally{if(fiscalPdfInFlight.get(id)===job)fiscalPdfInFlight.delete(id);}
  }
  return cached.matched?gmailObligationAssessment({...params,history:{...params.history,pdfFiscalRecognized:true}}):direct;
}
function multipartProofReply({to,subject,text,attachments=[],messageId,references}){
  const boundary='intensiva_proof_'+crypto.randomBytes(12).toString('hex'),lines=[
    'From: '+headerSafe(GMAIL_ACCOUNT),'To: '+to.map(headerSafe).join(', '),'Subject: '+mimeHeader(subject),
    ...(messageId?['In-Reply-To: '+headerSafe(messageId),'References: '+headerSafe([references,messageId].filter(Boolean).join(' '))]:[]),
    'MIME-Version: 1.0','Content-Type: multipart/mixed; boundary="'+boundary+'"','',
    '--'+boundary,'Content-Type: text/plain; charset="UTF-8"','Content-Transfer-Encoding: base64','',Buffer.from(text).toString('base64'),''
  ];
  for(const item of attachments){
    const filename=safeAttachmentBase(String(item.filename||'comprovante').replace(/\.[^.]+$/,''),'comprovante')+(String(item.filename||'').match(/\.[A-Za-z0-9]{2,5}$/)?.[0]||'');
    lines.push('--'+boundary,'Content-Type: '+headerSafe(item.mimeType||'application/octet-stream'),'Content-Disposition: attachment; filename="'+filename+'"','Content-Transfer-Encoding: base64','',String(item.data||''),'');
  }
  lines.push('--'+boundary+'--','');return lines.join('\r\n');
}
async function gmailFullMessage(id, includeData=false){
  const message = await gmailApi(`/messages/${encodeURIComponent(id)}?format=full`);
  const headers = messageHeaders(message.payload), parts={plain:[],html:[],pdfs:[]};
  collectMessageParts(message.payload, parts);
  const body = parts.plain.join('\n').trim() || htmlToText(parts.html.join('\n'));
  const pdfs = await Promise.all(parts.pdfs.map(async pdf=>{
    let data = includeData ? pdf.inlineData : '';
    if (includeData && !data && pdf.attachmentId) {
      const attachment = await gmailApi(`/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(pdf.attachmentId)}`);
      data = attachment.data;
    }
    return {filename:pdf.filename,data:data || ''};
  }));
  return {message,headers,body,pdfs};
}
async function pdfBufferText(buffer){
  const pdfjs=await import('pdfjs-dist/legacy/build/pdf.mjs'),document=await pdfjs.getDocument({data:new Uint8Array(buffer),disableWorker:true}).promise;
  let text='';
  try{for(let pageNumber=1;pageNumber<=document.numPages;pageNumber++){const page=await document.getPage(pageNumber),content=await page.getTextContent();text+=content.items.map(item=>item.str).join(' ')+'\n';}}
  finally{await document.destroy();}
  return text;
}
async function nfseAttachmentSummary(id,history={}){
  if(Number(history.attachmentSummaryVersion||0)>=3)return history;
  const {headers,body,pdfs}=await gmailFullMessage(id,true),assessment=gmailOrderAssessment({from:headers.from,subject:headers.subject,body,pdfs});
  if(!assessment.eligible)return history;
  const texts=[];
  for(const pdf of pdfs){if(!pdf.data)continue;try{texts.push(await pdfBufferText(decodeBase64Url(pdf.data)))}catch(error){console.warn('PDF não interpretado:',pdf.filename,error.message)}}
  const all=[headers.subject||'',assessment.freshBody||body,...texts].join('\n');
  const gross=(all.match(/(?:VALOR\s+TOTAL\s+DA\s+NF|Total Bruto|Valor Repasse|Total Repasse)\s*:?(?:\s*R\$)?\s*([\d.]+,\d{2})/i)||[])[1]||'';
  const net=(all.match(/(?:VALOR\s+L[IÍ]QUIDO|Total\s+L[IÍ]QUIDO|L[IÍ]QUIDO\s+(?:A\s+RECEBER|ESTIMADO))\s*:?(?:\s*R\$)?\s*([\d.]+,\d{2})/i)||[])[1]||'';
  const dueDate=(all.match(/(?:VENCIMENTO|pagamento\s+programado\s+para)\s*#?\s*(\d{2}\/\d{2}\/\d{4})/i)||[])[1]||assessment.dueDate||'';
  const sendDeadline=extractSendDeadline(all)||assessment.sendDeadline||'';
  const amount=gross?String(Number(gross.replace(/\./g,'').replace(',','.'))):String(history.grossAmount||'');
  const netAmount=net?String(Number(net.replace(/\./g,'').replace(',','.'))):String(history.netAmount||'');
  return saveOrderStatus(id,{status:history.status||'novo',grossAmount:amount,netAmount,dueDate,sendDeadline,attachmentSummaryAt:new Date().toISOString(),attachmentSummaryVersion:3});
}
async function obligationAttachmentSummary(id,history={}){
  if(Number(history.obligationSummaryVersion||0)>=7)return history;
  const {headers,body,pdfs}=await gmailFullMessage(id,true),assessment=await assessFiscalMessage(id,{from:headers.from,subject:headers.subject,body,pdfs,history});
  if(!assessment.eligible)return history;
  const guides=[];
  for(const pdf of pdfs){
    if(!pdf.data)continue;
    try{
      const text=await pdfBufferText(decodeBase64Url(pdf.data));
      if(!isPaymentGuide(pdf.filename,text))continue;
      const label=paymentGuideLabel(pdf.filename,text);
      const amounts=[...text.matchAll(/(?:R\$\s*)?([\d.]+,\d{2})/g)].map(match=>match[1]),preferred=(text.match(/(?:Valor\s+Total\s+do\s+Documento|Valor\s+Total|Total\s+a\s+Recolher|Total)\s*:?(?:\s*R\$)?\s*([\d.]+,\d{2})/i)||[])[1],value=preferred||amounts.at(-1)||'';
      const due=(text.match(/(?:Data\s+de\s+Vencimento|Vencimento)\s*:?[\s\S]{0,30}?(\d{2}\/\d{2}\/\d{4})/i)||[])[1]||'';
      const barcodes=paymentCodesFromText(text),components=paymentGuideComponents(text),barcode=preferredPaymentCode(barcodes);
      guides.push({label:String(label||'DARF').toUpperCase(),value,dueDate:due,components,barcode,filename:pdf.filename});
    }catch(error){console.warn('Guia não interpretada:',pdf.filename,error.message)}
  }
  const dueDates=guides.map(item=>brDateToIso(item.dueDate)).filter(Boolean).sort(),dueDate=dueDates[0]||assessment.dueDate||history.dueDate||'';
  return saveOrderStatus(id,{status:history.status||'novo',kind:'obligation',obligationType:assessment.obligationType,competence:assessment.competence,dueDate,obligationGuides:guides,obligationSummaryAt:new Date().toISOString(),obligationSummaryVersion:7});
}

function loadClient(){
  if (!fs.existsSync(PFX_PATH)) throw new Error(`Certificado não encontrado em ${PFX_PATH}`);
  if (!PFX_PASSWORD) throw new Error('Senha do certificado não configurada.');
  const content = fs.readFileSync(PFX_PATH);
  return new NfseClient({
    environment: MODE === 'producao' ? 'production' : 'sandbox',
    certificate: { content, password: PFX_PASSWORD },
    defaults: {
      prestador: {
        cnpj: profiles.issuer.cnpj,
        tpInsc: '2',
        cLocEmi: profiles.issuer.cLocEmi,
        serie: process.env.NFSE_DPS_SERIE || profiles.issuer.serie,
        opSimpNac: profiles.issuer.opSimpNac,
        regEspTrib: profiles.issuer.regEspTrib
      }
    }
  });
}

function loadPfxMaterial(){
  if (!fs.existsSync(PFX_PATH)) throw new Error(`Certificado não encontrado em ${PFX_PATH}`);
  if (!PFX_PASSWORD) throw new Error('Senha do certificado não configurada.');
  return loadPfxFromBuffer(fs.readFileSync(PFX_PATH), PFX_PASSWORD);
}

function makeDpsNumber(){
  // 13 dígitos e praticamente único para o volume do app.
  return String(Date.now()).slice(-13);
}

function dateISOFromCompetence(comp){
  const raw = String(comp||'').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw))
    throw new Error('Competência deve ser informada como data completa (AAAA-MM-DD).');
  const d = new Date(raw + 'T12:00:00-03:00');
  if (Number.isNaN(d.getTime())) throw new Error('Competência inválida.');
  const todayBR = new Date(Date.now() - 3*3600*1000).toISOString().slice(0,10);
  if (raw > todayBR) throw new Error('Competência futura não é permitida.');
  if (!raw.endsWith('-01')) throw new Error('Para pedidos mensais, informe o primeiro dia do mês da competência.');
  if (MODE === 'producao' && raw.slice(0,7) !== todayBR.slice(0,7))
    throw new Error(`Em produção, a competência fiscal deve ser o mês da emissão (${todayBR.slice(5,7)}/${todayBR.slice(0,4)}). O mês dos serviços deve permanecer somente na descrição.`);
  return raw;
}

function nowBrazilISO(){
  // Cloud Run trabalha em UTC; constrói timestamp explícito -03:00.
  const now = new Date(Date.now() - 3*3600*1000);
  return now.toISOString().slice(0,19) + '-03:00';
}

function enviarEventoSefin(pedidoRegistroEventoXmlGZipB64,pfx,chave,ambiente){
  const base=ambiente==='producao'?'https://sefin.nfse.gov.br/SefinNacional':'https://sefin.producaorestrita.nfse.gov.br/SefinNacional';
  const url=new URL(`${base}/nfse/${chave}/eventos`);
  const payload=JSON.stringify({pedidoRegistroEventoXmlGZipB64});
  return new Promise((resolve,reject)=>{
    const request=https.request({method:'POST',hostname:url.hostname,path:url.pathname,headers:{Accept:'application/json','Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)},key:pfx.privateKeyPem,cert:pfx.certPem,rejectUnauthorized:true,timeout:60000},response=>{
      const chunks=[];
      response.on('data',chunk=>chunks.push(chunk));
      response.on('end',()=>{
        const raw=Buffer.concat(chunks).toString('utf8');
        let body=raw;try{body=raw?JSON.parse(raw):null}catch{}
        resolve({status:response.statusCode||0,body});
      });
    });
    request.on('timeout',()=>request.destroy(new Error('A SEFIN demorou mais de 60 segundos para responder.')));
    request.on('error',reject);
    request.end(payload);
  });
}

function consultarEventoSefin(pfx,chave,ambiente){
  const base=ambiente==='producao'?'https://sefin.nfse.gov.br/SefinNacional':'https://sefin.producaorestrita.nfse.gov.br/SefinNacional';
  const url=new URL(`${base}/nfse/${chave}/eventos/101101/1`);
  return new Promise((resolve,reject)=>{
    const request=https.request({method:'GET',hostname:url.hostname,path:url.pathname,headers:{Accept:'application/json'},key:pfx.privateKeyPem,cert:pfx.certPem,rejectUnauthorized:true,timeout:60000},response=>{
      const chunks=[];
      response.on('data',chunk=>chunks.push(chunk));
      response.on('end',()=>{
        const raw=Buffer.concat(chunks).toString('utf8');
        let body=raw;try{body=raw?JSON.parse(raw):null}catch{}
        resolve({status:response.statusCode||0,body});
      });
    });
    request.on('timeout',()=>request.destroy(new Error('A consulta do evento demorou mais de 60 segundos.')));
    request.on('error',reject);
    request.end();
  });
}

function cancellationSuccess(body){
  const compressed=body?.eventoXmlGZipB64||body?.EventoXmlGZipB64||body?.eventXmlGZipB64;
  if(!compressed)return null;
  return {ok:true,eventXml:gunzipBase64(compressed),protocol:body?.nReg||body?.NReg||'',body};
}

async function persistCancellation(orderId,{chave,cMotivo,xMotivo,eventXml='',protocol=''}){
  if(!orderId){const orders=await listFirestoreJson('gmailOrders'),match=orders.find(item=>String(item?.accessKey||'').replace(/\D/g,'')===chave);orderId=String(match?.gmailMessageId||'');}
  if(!orderId||!/^[A-Za-z0-9_-]+$/.test(orderId))return null;
  const current=await orderStatus(orderId),now=new Date().toISOString(),chain=Array.isArray(current.nfseChain)?current.nfseChain.map(item=>({...item})):[];
  const found=chain.find(item=>String(item.accessKey||'').replace(/\D/g,'')===chave);
  if(found){found.status='cancelada';found.at=found.at||now}else chain.push({accessKey:chave,status:'cancelada',at:now});
  return saveOrderStatus(orderId,{status:'cancelada',accessKey:chave,nfseXml:current.nfseXml||'',cancelReason:xMotivo,cancelReasonCode:cMotivo,cancellationEventXml:eventXml,cancellationProtocol:protocol,nfseChain:chain});
}

function sefinErrors(body){
  const errors=extrairErros(body);
  if(errors.length===1&&errors[0]?.Codigo==='DESCONHECIDO'&&body?.erro&&!Array.isArray(body.erro)){
    const error=body.erro;
    return [{Codigo:String(error.codigo||error.Codigo||'SEFIN'),Descricao:String(error.descricao||error.mensagem||error.message||'Evento rejeitado.'),...(error.complemento?{Complemento:String(error.complemento)}:{})}];
  }
  return errors;
}

function ibsCbsXml(){
  // Perfil padrão da Intensiva para serviços de saúde humana:
  // operação regular, tomador = adquirente = destinatário e redução legal de 60%.
  // A SEFIN calcula base, alíquotas e valores de IBS/CBS a partir destes códigos.
  return '<IBSCBS>' +
    '<finNFSe>0</finNFSe>' +
    '<indFinal>0</indFinal>' +
    '<cIndOp>030102</cIndOp>' +
    '<indDest>0</indDest>' +
    '<valores><trib><gIBSCBS>' +
    '<CST>200</CST>' +
    '<cClassTrib>200029</cClassTrib>' +
    '</gIBSCBS></trib></valores>' +
    '</IBSCBS>';
}

function buildNote(body){
  const profile = profiles[body.profile];
  if (!profile) throw new Error('Perfil HSA/HSI inválido.');
  const total = money(body.total);
  if (!(total > 0)) throw new Error('Valor total inválido.');
  if (!body.description?.trim()) throw new Error('Descrição vazia.');

  const irrfRate = Number(body.irrfRate ?? profile.tax.irrfRate ?? 1.5);
  const pisRate = Number(body.pisRate ?? profile.tax.pisRate);
  const cofinsRate = Number(body.cofinsRate ?? profile.tax.cofinsRate);
  const csllRate = Number(body.csllRate ?? profile.tax.csllRate ?? 1);
  const irrf = money(total * irrfRate / 100);
  const pis = money(total * pisRate / 100);
  const cofins = money(total * cofinsRate / 100);
  const csll = money(total * csllRate / 100);
  const socialTotal = money(total * (pisRate + cofinsRate + csllRate) / 100);
  // No leiaute atual, vRetCSLL recebe o total agregado das contribuições
  // sociais retidas (PIS + COFINS + CSLL), conforme tpRetPisCofins.
  const socialRetained = socialTotal > 0 ? socialTotal : csll;
  const competence = dateISOFromCompetence(body.competence);

  const service = {
    cTribNac: String(body.cTribNac || profile.service.cTribNac),
    cLocPrestacao: String(body.cLocPrestacao || profile.service.cLocPrestacao),
    cNBS: String(body.cNBS || profile.service.cNBS),
    xDescServ: body.description.trim()
  };
  // Mantém IM, telefone e e-mail do perfil mesmo quando a revisão do frontend
  // sobrescreve os campos editáveis do tomador.
  const taker = body.taker && body.taker.CNPJ ? {
    ...profile.taker,
    ...body.taker,
    end: {
      ...profile.taker.end,
      ...(body.taker.end || {}),
      endNac: {
        ...profile.taker.end?.endNac,
        ...body.taker.end?.endNac
      }
    }
  } : profile.taker;
  const issRetention = String(body.issRetention || profile.tax.issRetention);

  return {
    prestador: {
      cnpj: profiles.issuer.cnpj,
      tpInsc: '2',
      cLocEmi: profiles.issuer.cLocEmi,
      serie: process.env.NFSE_DPS_SERIE || profiles.issuer.serie,
      opSimpNac: profiles.issuer.opSimpNac,
      regEspTrib: profiles.issuer.regEspTrib
    },
    servico: service,
    emissao: {
      nDPS: body.nDPS || makeDpsNumber(),
      dhEmi: new Date(Date.now() - 60000 - 3*3600000).toISOString().slice(0,19) + "-03:00",
      dCompet: competence,
      valores: { vServ: fixed(total) },
      tomador: taker,
      // Para opSimpNac=1 (não optante), o ADN determina a alíquota municipal.
      // Informar pAliq na DPS causa rejeição de schema, embora ela apareça na NFS-e final.
      tributacaoMunicipal: { tribISSQN:'1', tpRetISSQN:issRetention },
      tributacaoFederal: {
        piscofins: {
          CST:String(body.pisCofinsCst || profile.tax.pisCofinsCst),
          vBCPisCofins:fixed(total),
          pAliqPis:String(pisRate),
          pAliqCofins:String(cofinsRate),
          vPis:fixed(pis), vCofins:fixed(cofins),
          tpRetPisCofins:String(body.tpRetPisCofins || profile.tax.tpRetPisCofins)
        },
        vRetIRRF: irrf ? fixed(irrf) : undefined,
        vRetCSLL: socialRetained ? fixed(socialRetained) : undefined
      },
      totTrib:{
        pTotTribFed:String(body.pTotTribFed || '13.45'),
        pTotTribEst:String(body.pTotTribEst || '0.00'),
        pTotTribMun:String(body.pTotTribMun || '2.00')
      }
    }
  };
}

app.get('/health', (_req,res)=>res.json({
  ok:true,
  app:'Intensiva NF Backend',
  mode:MODE,
  productionEnabled:ALLOW_PRODUCTION,
  certificateMounted:fs.existsSync(PFX_PATH)
}));

app.get('/certificate/status', requireKey, (_req,res)=>{
  try{
    // O SDK só valida efetivamente o PFX ao construir o cliente/usar o certificado.
    loadClient();
    res.json({ok:true, mounted:true, mode:MODE, message:'Certificado e configuração carregados.'});
  }catch(e){ res.status(500).json({ok:false,error:e.message}); }
});

app.get('/settings/drive',requireKey,async(_req,res)=>{
  try{const saved=await firestoreJson('appSettings','drive');res.json({ok:true,path:normalizedDrivePath(saved?.path||'Intensiva NFS-e')})}
  catch(e){res.status(502).json({ok:false,error:e.message})}
});
app.post('/settings/drive',requireKey,async(req,res)=>{
  try{
    const destination=await ensureDrivePath(req.body?.path);
    await saveFirestoreJson('appSettings','drive',{path:destination.path,folderId:destination.folderId,updatedAt:new Date().toISOString()});
    res.json({ok:true,path:destination.path,message:'Pasta localizada ou criada com sucesso.'});
  }catch(e){res.status(400).json({ok:false,error:e.message})}
});

app.get('/gmail/status', requireKey, async (_req,res)=>{
  try{
    if (!gmailConfigured()) return res.json({ok:true, configured:false, account:GMAIL_ACCOUNT});
    const profile = await gmailApi('/profile');
    res.json({ok:true, configured:true, account:profile.emailAddress || GMAIL_ACCOUNT});
  }catch(e){ res.status(502).json({ok:false,configured:true,error:e.message}); }
});

async function listDefinitiveGmailOrders(q='newer_than:365d {from:repassemedico.hsi@redesc.org.br from:servicosmedicos@hsan.com.br from:capitalcontadores.com.br} {subject:Repasse subject:"Emissão NF" subject:"UTI Neonatal" subject:Impostos subject:"Fechamento da Folha" subject:"Fechamento Folha Mensal"}',maxResults=30){
  q=String(q).slice(0,500);maxResults=Math.min(30,Math.max(1,Number(maxResults||20)));
  const listing=await gmailApi(`/messages?${new URLSearchParams({q,maxResults:String(maxResults)})}`);
  const extraQuery='newer_than:90d from:capitalcontadores.com.br has:attachment filename:pdf -in:spam -in:trash';
  const extra=await gmailApi(`/messages?${new URLSearchParams({q:extraQuery,maxResults:'20'})}`);
  const rhQuery="newer_than:30d from:rh2@capitalcontadores.com.br has:attachment filename:pdf"; const rh=await gmailApi(`/messages?${new URLSearchParams({q:rhQuery,maxResults:"10"})}`); const candidates=[...new Map([...(rh.messages||[]),...(listing.messages||[]),...(extra.messages||[])].map(item=>[item.id,item])).values()];
  const inspected=await Promise.all(candidates.map(async item=>{const {message,headers,body,pdfs}=await gmailFullMessage(item.id,false),history=await orderStatus(item.id),order=gmailOrderAssessment({from:headers.from,subject:headers.subject,body,pdfs}),obligation=await assessFiscalMessage(item.id,{from:headers.from,subject:headers.subject,body,pdfs,history}),assessment=order.eligible?{kind:'nfse',...order}:obligation;return{id:item.id,threadId:item.threadId,subject:headers.subject||'(sem assunto)',from:headers.from||'',date:headers.date||'',snippet:message.snippet||'',pdfCount:pdfs.length,pdfNames:pdfs.map(x=>x.filename),history,...assessment}}));
  return{q,messages:inspected.filter(x=>x.eligible),ignoredCount:inspected.filter(x=>!x.eligible).length};
}

app.get('/gmail/messages', requireKey, async (req,res)=>{
  try{
    const result=await listDefinitiveGmailOrders(req.query.q,req.query.maxResults);
    res.json({ok:true,account:GMAIL_ACCOUNT,...result});
  }catch(e){ res.status(502).json({ok:false,error:e.message}); }
});

app.get('/push/public-key',requireKey,(_req,res)=>res.json({ok:true,configured:Boolean(VAPID_PUBLIC_KEY&&VAPID_PRIVATE_KEY),publicKey:VAPID_PUBLIC_KEY}));
app.post('/push/subscribe',requireKey,async(req,res)=>{try{const subscription=req.body?.subscription;if(!subscription?.endpoint||!subscription?.keys?.p256dh||!subscription?.keys?.auth)return res.status(400).json({error:'Assinatura de notificação inválida.'});const id=crypto.createHash('sha256').update(subscription.endpoint).digest('hex');await saveFirestoreJson('pushSubscriptions',id,{subscription,createdAt:new Date().toISOString(),userAgent:String(req.get('user-agent')||'').slice(0,300)});res.json({ok:true})}catch(e){res.status(502).json({ok:false,error:e.message})}});
app.post('/monitor/gmail',requireKey,async(_req,res)=>{try{if(!VAPID_PUBLIC_KEY||!VAPID_PRIVATE_KEY)return res.status(503).json({error:'Notificações permanentes ainda não configuradas.'});const {messages}=await listDefinitiveGmailOrders(undefined,20),state=await firestoreJson('monitorState','gmail')||{},known=new Set(state.messageIds||[]),fresh=known.size?messages.filter(x=>!known.has(x.id)&&x.history?.status==='novo'):[];await saveFirestoreJson('monitorState','gmail',{messageIds:messages.map(x=>x.id).slice(0,100),checkedAt:new Date().toISOString()});let sent=0;if(fresh.length){webpush.setVapidDetails(`mailto:${GMAIL_ACCOUNT}`,VAPID_PUBLIC_KEY,VAPID_PRIVATE_KEY);const subscriptions=await listFirestoreJson('pushSubscriptions'),target=fresh.length===1?`/?pedido=${encodeURIComponent(fresh[0].id)}`:'/?novos=1',payload=JSON.stringify({title:fresh.length===1?'Novo pedido de NFS-e':`${fresh.length} novos pedidos de NFS-e`,body:fresh.length===1?`${fresh[0].senderLabel||fresh[0].from}: ${fresh[0].subject}`:'Há novos pedidos definitivos aguardando preparação.',url:target});for(const item of subscriptions){try{await webpush.sendNotification(item.subscription,payload);sent++}catch(e){console.warn('Falha ao enviar push:',e.statusCode||e.message)}}}res.json({ok:true,checked:messages.length,newOrders:fresh.length,notificationsSent:sent})}catch(e){console.error(e);res.status(502).json({ok:false,error:e.message})}});

app.post('/orders/:id/status', requireKey, async (req,res)=>{
  try{
    const id=String(req.params.id||''),status=String(req.body?.status||'');
    if(!/^[A-Za-z0-9_-]+$/.test(id))return res.status(400).json({error:'Identificador de pedido inválido.'});
    if(!['em_uso','homologado','emitida','nf_gerada','enviado','cancelada','substituida'].includes(status))return res.status(400).json({error:'Situação do pedido inválida.'});
    const nfseXml=String(req.body?.nfseXml||'');
    if(nfseXml.length>900000)return res.status(400).json({error:'XML autorizado muito grande.'});
    const allowed=['originalAccessKey','originalNfseXml','replacementAccessKey','replacementNfseXml','cancelReason','cancelReasonCode','cancellationEventXml','cancellationProtocol','substitutionReason','grossAmount','competence','dueDate','sendDeadline','fileBaseName'];
    const extra=Object.fromEntries(allowed.filter(key=>req.body?.[key]!==undefined).map(key=>[key,String(req.body[key])]));
    if(req.body?.reissue===true)extra.reissue=true;
    if(req.body?.nfseChain!==undefined){
      if(!Array.isArray(req.body.nfseChain)||req.body.nfseChain.length>20)return res.status(400).json({error:'Histórico de substituições inválido.'});
      extra.nfseChain=req.body.nfseChain.map(item=>({accessKey:String(item?.accessKey||'').replace(/\D/g,''),status:String(item?.status||''),at:String(item?.at||'')})).filter(item=>item.accessKey.length===50);
    }
    if(String(extra.originalNfseXml||'').length>900000||String(extra.replacementNfseXml||'').length>900000)return res.status(400).json({error:'XML autorizado muito grande.'});
    const suppliedKey=String(req.body?.accessKey||'').replace(/\D/g,'');
    if(req.body?.accessKey!==undefined&&suppliedKey&&suppliedKey.length!==50)return res.status(400).json({error:'Chave de acesso da NFS-e inválida.'});
    const history=await saveOrderStatus(id,{status,hospital:req.body?.hospital||'',subject:req.body?.subject||'',...(suppliedKey?{accessKey:suppliedKey}:{}),...(nfseXml?{nfseXml}:{}),...extra});
    res.json({ok:true,history});
  }catch(e){res.status(502).json({ok:false,error:e.message});}
});

app.get('/gmail/messages/:id', requireKey, async (req,res)=>{
  try{
    const id = String(req.params.id || '');
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return res.status(400).json({error:'Identificador de mensagem inválido.'});
    const {headers,body,pdfs} = await gmailFullMessage(id, true);
    const history=await orderStatus(id),order=gmailOrderAssessment({from:headers.from,subject:headers.subject,body,pdfs});
    const assessment=order.eligible?{kind:'nfse',...order}:await assessFiscalMessage(id,{from:headers.from,subject:headers.subject,body,pdfs,history});
    if (!assessment.eligible) return res.status(422).json({error:`Este e-mail não foi reconhecido como pedido definitivo: ${assessment.reason}.`});
    res.json({ok:true,id,subject:headers.subject || '',from:headers.from || '',date:headers.date || '',body:assessment.freshBody || body,pdfs,history,...assessment});
  }catch(e){ res.status(502).json({ok:false,error:e.message}); }
});

app.get('/gmail/messages/:id/summary',requireKey,async(req,res)=>{
  try{
    const id=String(req.params.id||'');if(!/^[A-Za-z0-9_-]+$/.test(id))return res.status(400).json({error:'Identificador inválido.'});
    const history=await orderStatus(id),summary=await nfseAttachmentSummary(id,history);
    res.json({ok:true,history:summary});
  }catch(e){res.status(502).json({ok:false,error:e.message})}
});

app.post('/obligations/:id/mark-paid',requireKey,async(req,res)=>{
  try{
    const id=String(req.params.id||''),submittedProofFiles=Array.isArray(req.body?.proofFiles)?req.body.proofFiles:[],proofFiles=submittedProofFiles.slice(0,10),proofNames=proofFiles.map(file=>String(file?.name||'comprovante').slice(0,180)).filter(Boolean);
    if(!/^[A-Za-z0-9_-]+$/.test(id))return res.status(400).json({error:'Identificador inválido.'});
    if(!proofNames.length)return res.status(400).json({error:'Informe ao menos um comprovante.'});
    if(submittedProofFiles.length>10||proofFiles.some(file=>!/^(application\/pdf|image\/(?:png|jpeg|webp))$/i.test(String(file?.type||''))))return res.status(400).json({error:'Use até 10 comprovantes em PDF, PNG, JPG ou WEBP.'});
    if(proofFiles.reduce((total,file)=>total+Number(file?.size||0),0)>18*1024*1024)return res.status(400).json({error:'Os comprovantes ultrapassam 18 MB.'});
    const next=await saveOrderStatus(id,{status:'comprovado',kind:'obligation',proofAttachedAt:new Date().toISOString(),proofNames});
    res.json({ok:true,history:next});
  }catch(e){res.status(502).json({ok:false,error:e.message||'Não foi possível informar o pagamento.'})}
});

app.post('/obligations/:id/send-proof',requireKey,async(req,res)=>{
  try{
    const id=String(req.params.id||''),attachments=Array.isArray(req.body?.attachments)?req.body.attachments:[];
    if(!/^[A-Za-z0-9_-]+$/.test(id))return res.status(400).json({error:'Identificador inválido.'});
    if(!attachments.length||attachments.length>10)return res.status(400).json({error:'Anexe entre 1 e 10 comprovantes.'});
    let total=0;for(const item of attachments){if(!/^(application\/pdf|image\/(?:png|jpeg|webp))$/i.test(String(item.mimeType||'')))return res.status(400).json({error:'Use comprovantes em PDF, PNG, JPG ou WEBP.'});total+=Buffer.byteLength(String(item.data||''),'base64');}
    if(total>18*1024*1024)return res.status(400).json({error:'Os comprovantes ultrapassam 18 MB.'});
    const {message,headers,body,pdfs}=await gmailFullMessage(id,false),history=await orderStatus(id),assessment=await assessFiscalMessage(id,{from:headers.from,subject:headers.subject,body,pdfs,history});
    if(!assessment.eligible)return res.status(422).json({error:'Este e-mail não foi reconhecido como obrigação fiscal ou folha.'});
    const recipients=requestedReplyRecipients(body,headers.from);if(!recipients.length)throw new Error('Não foi possível identificar um destinatário seguro.');
    const subject=replySubject(headers.subject),text=String(req.body?.text||'Prezados,\n\nSeguem anexos os comprovantes de pagamento.\n\nAtenciosamente,\nIntensiva Cuidados Críticos Neonatais Ltda.').slice(0,5000);
    const raw=multipartProofReply({to:recipients,subject,text,attachments,messageId:headers['message-id'],references:headers.references});
    const sent=await googleApi('https://gmail.googleapis.com/gmail/v1/users/me/messages/send',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({raw:encodeBase64Url(raw),threadId:message.threadId})});
    const next=await saveOrderStatus(id,{status:'comprovado',kind:'obligation',obligationType:assessment.obligationType,competence:assessment.competence,dueDate:assessment.dueDate,proofAttachedAt:history.proofAttachedAt||new Date().toISOString(),proofSentAt:new Date().toISOString(),proofNames:attachments.map(x=>String(x.filename||'comprovante')).slice(0,10),gmailSentMessageId:sent.id||''});
    res.json({ok:true,history:next});
  }catch(e){res.status(502).json({ok:false,error:e.message})}
});
app.post('/obligations/:id/attach-darf',requireKey,async(req,res)=>{
  try{
    const id=String(req.params.id||''),attachments=Array.isArray(req.body?.attachments)?req.body.attachments:[];
    if(!/^[A-Za-z0-9_-]+$/.test(id))return res.status(400).json({error:'Identificador inválido.'});
    if(!attachments.length||attachments.length>5)return res.status(400).json({error:'Anexe a nova DARF em PDF ou imagem.'});
    let total=0;for(const item of attachments){if(!/^(application\/pdf|image\/(?:png|jpeg|webp))$/i.test(String(item.mimeType||'')))return res.status(400).json({error:'Use a DARF em PDF, PNG, JPG ou WEBP.'});total+=Buffer.byteLength(String(item.data||''),'base64');}
    if(total>18*1024*1024)return res.status(400).json({error:'A nova DARF ultrapassa 18 MB.'});
    const {message,headers,body,pdfs}=await gmailFullMessage(id,false),history=await orderStatus(id),assessment=await assessFiscalMessage(id,{from:headers.from,subject:headers.subject,body,pdfs,history});
    const recipients=requestedReplyRecipients(body,headers.from);if(!recipients.length)throw new Error('Não foi possível identificar um destinatário seguro para a resposta.');
    const raw=multipartProofReply({to:recipients,subject:replySubject(headers.subject),text:String(req.body?.text||'Segue a DARF reemitida, com novo vencimento.').slice(0,5000),attachments,messageId:headers['message-id'],references:headers.references});
    const sent=await googleApi('https://gmail.googleapis.com/gmail/v1/users/me/messages/send',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({raw:encodeBase64Url(raw),threadId:message.threadId})});
    const next=await saveOrderStatus(id,{status:'darf_reemitida',kind:'obligation',obligationType:assessment.obligationType,competence:assessment.competence,dueDate:assessment.dueDate,newDarfAttachedAt:new Date().toISOString(),newDarfNames:attachments.map(x=>String(x.filename||'DARF')).slice(0,5),newDarfSentMessageId:sent.id||''});
    res.json({ok:true,history:next});
  }catch(e){res.status(502).json({ok:false,error:e.message})}
});
app.get('/obligations/:id/summary',requireKey,async(req,res)=>{
  try{
    const id=String(req.params.id||'');if(!/^[A-Za-z0-9_-]+$/.test(id))return res.status(400).json({error:'Identificador inválido.'});
    const history=await orderStatus(id),summary=await obligationAttachmentSummary(id,history);
    res.json({ok:true,history:summary});
  }catch(e){res.status(502).json({ok:false,error:e.message})}
});

async function replyPackageForOrder(id){
  const history=await orderStatus(id),xml=String(history.replacementNfseXml||history.nfseXml||''),chave=String(history.replacementAccessKey||history.accessKey||'').replace(/\D/g,'');
  if(!['emitida','nf_gerada','enviado','substituida'].includes(history.status)||chave.length!==50||!xml.includes(chave))
    throw new Error('Este pedido ainda não possui uma NFS-e real autorizada disponível.');
  const {message,headers,body}=await gmailFullMessage(id,false),recipients=requestedReplyRecipients(body,headers.from),subject=replySubject(headers.subject),text=replyBody(chave);
  if(!recipients.length)throw new Error('Não foi possível identificar um destinatário seguro para a resposta.');
  return{history,xml,chave,message,headers,recipients,subject,text};
}

function invoiceWasSent(history={},key=''){
  const currentKey=String(key||'').replace(/\D/g,'');
  if(currentKey.length!==50)return false;
  const recordedKey=String(history.sentAccessKey||'').replace(/\D/g,'');
  if(recordedKey)return recordedKey===currentKey&&Boolean(history.sentAt&&history.gmailSentMessageId);
  const prior=(Array.isArray(history.deliveryHistory)?history.deliveryHistory:[]).some(item=>String(item?.accessKey||'').replace(/\D/g,'')===currentKey&&item?.sentAt);
  if(prior)return true;
  // Compatibilidade com históricos antigos: só considere o envio genérico quando
  // não houve cancelamento/reemissão de uma chave diferente.
  const chain=Array.isArray(history.nfseChain)?history.nfseChain:[];
  const hasOlderInvoice=chain.some(item=>String(item?.accessKey||'').replace(/\D/g,'')!==currentKey&&['cancelada','substituida'].includes(item?.status));
  return !hasOlderInvoice&&Boolean(history.sentAt&&history.gmailSentMessageId);
}

app.get('/orders/:id/reply-preview',requireKey,async(req,res)=>{
  try{
    const id=String(req.params.id||'');if(!/^[A-Za-z0-9_-]+$/.test(id))return res.status(400).json({error:'Identificador de pedido inválido.'});
    const p=await replyPackageForOrder(id);
    res.json({ok:true,to:p.recipients,subject:p.subject,body:p.text,attachments:['DANFSe-'+p.chave+'.pdf','NFS-e-'+p.chave+'.xml'],willArchiveInDrive:true,alreadySent:invoiceWasSent(p.history,p.chave)});
  }catch(e){res.status(400).json({ok:false,error:e.message})}
});

app.post('/orders/:id/send-reply',requireKey,async(req,res)=>{
  try{
    const id=String(req.params.id||'');if(!/^[A-Za-z0-9_-]+$/.test(id))return res.status(400).json({error:'Identificador de pedido inválido.'});
    if(req.body?.confirmation!=='ENVIAR NFS-E')return res.status(400).json({error:'Confirmação de envio ausente.'});
    const p=await replyPackageForOrder(id);
    if(invoiceWasSent(p.history,p.chave))return res.json({ok:true,alreadySent:true,history:p.history});
    const requested=Array.isArray(req.body?.recipients)?req.body.recipients.map(emailAddress):[],allowed=new Set(p.recipients),recipients=requested.filter(x=>allowed.has(x));
    if(!recipients.length||recipients.length!==requested.length)return res.status(400).json({error:'Os destinatários não correspondem aos endereços identificados no pedido.'});
    const fileBaseName=safeAttachmentBase(req.body?.fileBaseName,'NFS-e-'+p.chave);
    const pdf=await buildDanfsePdf(p.xml,{mode:MODE});
    const archivedKey=String(p.history.driveArchiveAccessKey||'').replace(/\D/g,'');
    const hasOlderInvoice=(Array.isArray(p.history.nfseChain)?p.history.nfseChain:[]).some(item=>String(item?.accessKey||'').replace(/\D/g,'')!==p.chave&&['cancelada','substituida'].includes(item?.status));
    let driveArchive=(archivedKey===p.chave||(!archivedKey&&!hasOlderInvoice))?p.history.driveArchive:null;
    if(!driveArchive){
      const driveSettings=await firestoreJson('appSettings','drive')||{path:'Intensiva NFS-e'};
      driveArchive=await archiveInvoice(p.chave,p.xml,pdf,p.history.issuedAt,driveSettings.path,fileBaseName);
      await saveOrderStatus(id,{driveArchive,driveArchiveAccessKey:p.chave});
    }
    const raw=multipartReply({to:recipients,subject:p.subject,text:p.text,pdf,xml:p.xml,fileBaseName,messageId:p.headers['message-id'],references:p.headers.references});
    const sent=await googleApi('https://gmail.googleapis.com/gmail/v1/users/me/messages/send',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({raw:encodeBase64Url(raw),threadId:p.message.threadId})});
    const history=await saveOrderStatus(id,{status:'enviado',accessKey:p.chave,nfseXml:p.xml,driveArchive,driveArchiveAccessKey:p.chave,fileBaseName,sentAccessKey:p.chave,gmailSentMessageId:sent.id||'',sentRecipients:recipients});
    res.json({ok:true,history,driveArchive,gmailMessageId:sent.id||'',recipients});
  }catch(e){console.error(e);res.status(502).json({ok:false,error:e.message||'Não foi possível enviar e arquivar a NFS-e.'})}
});

app.post('/nfse/preview', requireKey, (req,res)=>{
  try{
    const dps = buildNote(req.body);
    res.json({ok:true, mode:MODE, dps});
  }catch(e){ res.status(400).json({ok:false,error:e.message}); }
});

app.post('/nfse/danfse', requireKey, async (req,res)=>{
  try{
    const xml=String(req.body?.xml||''),chave=String(req.body?.chave||'').replace(/\D/g,'');
    if(!xml||xml.length>900000)return res.status(400).json({error:'XML autorizado não informado ou muito grande.'});
    if(chave.length!==50)return res.status(400).json({error:'Chave de acesso da NFS-e inválida.'});
    if(!xml.includes(chave))return res.status(400).json({error:'A chave informada não pertence ao XML autorizado.'});
    const pdf=await buildDanfsePdf(xml,{mode:MODE});
    res.set({
      'content-type':'application/pdf',
      'content-length':String(pdf.length),
      'content-disposition':`attachment; filename="DANFSe-${chave}.pdf"`,
      'cache-control':'private, no-store'
    });
    res.send(pdf);
  }catch(e){
    console.error(e);
    res.status(500).json({ok:false,error:e.message||'Não foi possível gerar o DANFSe.'});
  }
});

app.get('/nfse/xml/:chave', requireKey, async (req,res)=>{
  try{
    const chave=String(req.params.chave||'').replace(/\D/g,'');
    if(chave.length!==50)return res.status(400).json({error:'Chave de acesso da NFS-e inválida.'});
    const ambiente=MODE==='producao'?'producao':'restrita';
    const response=await consultarNfse(chave,loadPfxMaterial(),ambiente);
    if(response.status!==200)throw new Error(`A SEFIN não devolveu a NFS-e consultada (${response.status}).`);
    let body=response.body;
    if(typeof body==='string'){try{body=JSON.parse(body)}catch{}}
    const compressed=body?.nfseXmlGZipB64||body?.NfseXmlGZipB64||body?.nfse?.infNfse?.nfseXmlGZipB64;
    const xml=compressed?gunzipBase64(compressed):typeof body==='string'&&body.includes('<NFSe')?body:'';
    if(!xml||!xml.includes(chave))throw new Error('A consulta foi aceita, mas o XML autorizado não veio na resposta da SEFIN.');
    res.json({ok:true,chaveAcesso:chave,nfseXml:xml});
  }catch(e){
    console.error(e);
    res.status(502).json({ok:false,error:e.message||'Não foi possível recuperar a NFS-e pela chave.'});
  }
});

app.post('/nfse/cancel', requireKey, async (req,res)=>{
  try{
    const chave=String(req.body?.chave||'').replace(/\D/g,''),cMotivo=String(req.body?.cMotivo||''),xMotivo=String(req.body?.xMotivo||'').trim(),orderId=String(req.body?.orderId||'');
    if(chave.length!==50)return res.status(400).json({error:'Chave de acesso da NFS-e inválida.'});
    if(!['1','2','9'].includes(cMotivo))return res.status(400).json({error:'Motivo de cancelamento inválido.'});
    if(xMotivo.length<15||xMotivo.length>255)return res.status(400).json({error:'A justificativa deve ter entre 15 e 255 caracteres.'});
    if(MODE==='producao'&&(!ALLOW_PRODUCTION||req.body?.productionConfirmation!=='CANCELAR NOTA REAL'))return res.status(403).json({error:'Cancelamento em produção bloqueado.'});
    const ambiente=MODE==='producao'?'producao':'restrita',pfx=loadPfxMaterial();
    const existing=await consultarEventoSefin(pfx,chave,ambiente);
    const existingSuccess=existing.status===200?cancellationSuccess(existing.body):null;
    if(existingSuccess){const history=await persistCancellation(orderId,{chave,cMotivo,xMotivo,eventXml:existingSuccess.eventXml,protocol:existingSuccess.protocol});return res.json({...existingSuccess,reconciled:true,status:existing.status,history});}
    const tipo='101101',id='PRE'+chave+tipo,tpAmb=MODE==='producao'?'1':'2';
    const xml='<pedRegEvento xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infPedReg Id="'+id+'"><tpAmb>'+tpAmb+'</tpAmb><verAplic>IntensivaNF-1.0.9</verAplic><dhEvento>'+nowBrazilISO()+'</dhEvento><CNPJAutor>'+profiles.issuer.cnpj+'</CNPJAutor><chNFSe>'+chave+'</chNFSe><e101101><xDesc>Cancelamento de NFS-e</xDesc><cMotivo>'+cMotivo+'</cMotivo><xMotivo>'+escapeXml(xMotivo)+'</xMotivo></e101101></infPedReg></pedRegEvento>';
    const signed=signEnveloped(xml,id,'infPedReg',pfx),response=await enviarEventoSefin(gzipBase64(signed),pfx,chave,ambiente);
    let body=response.body;if(typeof body==='string'){try{body=JSON.parse(body)}catch{}}
    const success=response.status>=200&&response.status<300?cancellationSuccess(body):null;
    if(success){const history=await persistCancellation(orderId,{chave,cMotivo,xMotivo,eventXml:success.eventXml,protocol:success.protocol});return res.json({...success,status:response.status,history});}
    const erros=sefinErrors(body);
    const alreadyCancelled=erros.some(error=>String(error.Codigo||'').toUpperCase()==='E0840'||/evento de cancelamento.+j[aá] est[aá] vinculado/i.test(`${error.Descricao||''} ${error.Complemento||''}`));
    if(alreadyCancelled){const history=await persistCancellation(orderId,{chave,cMotivo,xMotivo});return res.json({ok:true,reconciled:true,alreadyCancelled:true,eventXml:'',protocol:'',status:response.status,history,message:'O cancelamento já estava registrado na SEFIN; o histórico local foi atualizado.'});}
    console.error('Cancelamento rejeitado pela SEFIN:',response.status,JSON.stringify(body));
    return res.status(400).json({ok:false,error:'Cancelamento rejeitado pela SEFIN.',erros,statusSefin:response.status});
  }catch(e){
    console.error('Falha no cancelamento:',e?.message,e?.response?.body||e?.body||'');
    const details=e?.response?.body||e?.body||e?.cause?.message||'',message=typeof details==='string'?details:details?.error?.message||details?.message||'';
    res.status(500).json({ok:false,error:message||e.message||'Não foi possível cancelar a NFS-e.'});
  }
});

app.post('/nfse/emit', requireKey, async (req,res)=>{
  try{
    if (MODE === 'producao' && !ALLOW_PRODUCTION)
      return res.status(403).json({error:'Produção bloqueada. Use homologação primeiro.'});
    if (MODE === 'producao' && req.body.productionConfirmation !== 'EMITIR NOTA REAL')
      return res.status(400).json({error:'Confirmação de produção ausente.'});

    const dps = buildNote(req.body);
    const ambiente = MODE === 'producao' ? 'producao' : 'restrita';
    const built = buildDpsFromJson({ ambiente, ...dps });
    const issuerIm = String(profiles.issuer.im || '').replace(/\D/g, '');
    if (!issuerIm) throw new Error('Inscrição municipal do prestador não configurada.');
    let xml = built.xml.includes('<prest><CNPJ>' + profiles.issuer.cnpj + '</CNPJ><IM>') ? built.xml : built.xml.replace(
      /(<prest\b[^>]*>[\s\S]*?<(?:CNPJ|CPF)>[^<]+<\/(?:CNPJ|CPF)>)/,
      `$1<IM>${issuerIm}</IM>`
    );
    const substitution=req.body?.substitution;
    if(substitution){
      const originalKey=String(substitution.originalKey||'').replace(/\D/g,''),reason=String(substitution.reason||'').trim();
      if(originalKey.length!==50)throw new Error('Chave da NFS-e substituída inválida.');
      if(reason.length<15||reason.length>255)throw new Error('A justificativa da substituição deve ter entre 15 e 255 caracteres.');
      const subst=`<subst><chSubstda>${originalKey}</chSubstda><cMotivo>99</cMotivo><xMotivo>${escapeXml(reason)}</xMotivo></subst>`;
      xml=xml.replace(/(<cLocEmi>[^<]+<\/cLocEmi>)/,`$1${subst}`);
      if(!xml.includes(`<chSubstda>${originalKey}</chSubstda>`))throw new Error('Não foi possível vincular a NFS-e anterior à substituição.');
    }
    if (!xml.includes(`<IM>${issuerIm}</IM>`))
      throw new Error('Não foi possível incluir a IM do prestador na DPS.');
    const takerIm = String(dps.emissao.tomador?.IM || '').replace(/\D/g, '');
    if (takerIm && !new RegExp(`<toma>[\\s\\S]*?<IM>${takerIm}</IM>`).test(xml)) {
      xml = xml.replace(
        /(<toma\b[^>]*>[\s\S]*?<(?:CNPJ|CPF|NIF)>[^<]+<\/(?:CNPJ|CPF|NIF)>)/,
        `$1<IM>${takerIm}</IM>`
      );
    }
    if (takerIm && !new RegExp(`<toma>[\\s\\S]*?<IM>${takerIm}</IM>`).test(xml))
      throw new Error('Não foi possível incluir a IM do tomador na DPS.');
    if (!xml.includes('<IBSCBS>')) {
      xml = xml.replace('</infDPS>', `${ibsCbsXml()}</infDPS>`);
    }
    if (!xml.includes('<cClassTrib>200029</cClassTrib>'))
      throw new Error('Não foi possível incluir o padrão IBS/CBS da Intensiva na DPS.');
    const invoice = await emitirNfse(xml, loadPfxMaterial(), { ambiente, dpsId: built.id });

    res.json({
      ok:true,
      mode:MODE,
      chaveAcesso:invoice.chaveAcesso,
      idDps:invoice.idDps,
      nfseXml:invoice.nfseXml,
      alertas:invoice.alertas || []
    });
  }catch(e){
    if (e instanceof EmitirNotaError) {
      return res.status(400).json({ok:false,error:'SEFIN rejeitou a DPS.',erros:e.erros});
    }
    console.error(e);
    res.status(500).json({ok:false,error:e.message || 'Erro interno'});
  }
});

app.listen(PORT,()=>console.log(`Intensiva NF backend :${PORT} | ${MODE}`));
