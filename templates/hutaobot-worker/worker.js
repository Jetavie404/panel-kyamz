import http from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import {promisify} from 'node:util'
import {execFile} from 'node:child_process'
import ffmpegStatic from 'ffmpeg-static'

const execFileAsync=promisify(execFile)
const TOKEN=String(process.env.HUTAOBOT_WORKER_TOKEN||'').trim()
const PORT=Number(process.env.HUTAOBOT_WORKER_PORT||process.env.PORT||18787)
const HOST=process.env.HUTAOBOT_WORKER_HOST||'127.0.0.1'
const FFMPEG=process.env.FFMPEG_PATH||ffmpegStatic||'ffmpeg'
const BOT_BRIDGE=process.env.HUTAOBOT_BOT_BRIDGE_URL||'http://127.0.0.1:18788'
const MAX_BYTES=52*1024*1024
const MAX_DURATION=Math.max(1,Math.min(25,Number(process.env.HUTAOBOT_MAX_DURATION||25)))
const jobs=new Map()
let queue=Promise.resolve()
if(!TOKEN){console.error('[HutaoBot Worker] HUTAOBOT_WORKER_TOKEN tidak disediakan.');process.exit(1)}

const temp=ext=>path.join(os.tmpdir(),`hutao-worker-${crypto.randomBytes(10).toString('hex')}${ext}`)
async function run(args,timeout=150000){try{return await execFileAsync(FFMPEG,args,{timeout,maxBuffer:64*1024*1024})}catch(e){throw new Error(String(e.stderr||e.message||'FFmpeg gagal').slice(-900))}}
async function readBody(req,max=MAX_BYTES){const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>max)throw Object.assign(new Error('Ukuran upload melebihi batas.'),{status:413});chunks.push(chunk)}if(!size)throw Object.assign(new Error('Body kosong.'),{status:400});return Buffer.concat(chunks)}
function parseMultipart(buffer,type){
 const m=/boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(type||''));if(!m)throw Object.assign(new Error('Multipart boundary tidak ditemukan.'),{status:400})
 const boundary=Buffer.from(`--${m[1]||m[2]}`),fields=Object.create(null);let cursor=0
 while(true){const start=buffer.indexOf(boundary,cursor);if(start<0)break;let ps=start+boundary.length;if(buffer.subarray(ps,ps+2).toString()==='--')break;if(buffer.subarray(ps,ps+2).toString()==='\r\n')ps+=2
  const he=buffer.indexOf(Buffer.from('\r\n\r\n'),ps);if(he<0)break;const headers=buffer.subarray(ps,he).toString('utf8'),bs=he+4,next=buffer.indexOf(Buffer.concat([Buffer.from('\r\n'),boundary]),bs);if(next<0)break
  const disp=/content-disposition:\s*form-data;([^\r\n]+)/i.exec(headers)?.[1]||'',name=/name="([^"]+)"/i.exec(disp)?.[1],filename=/filename="([^"]*)"/i.exec(disp)?.[1]||''
  if(name)fields[name]={data:Buffer.from(buffer.subarray(bs,next)),filename,contentType:/content-type:\s*([^\r\n]+)/i.exec(headers)?.[1]?.trim()||''}
  cursor=next+2
 }return fields
}
function send(res,status,payload){const body=Buffer.from(JSON.stringify(payload));res.writeHead(status,{'content-type':'application/json; charset=utf-8','content-length':body.length,'cache-control':'no-store'});res.end(body)}
function secondsFrom(stderr,fallback){const hits=[...String(stderr||'').matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)],last=hits.at(-1),measured=last?Number(last[1])*3600+Number(last[2])*60+Number(last[3]):Number(fallback||5);return Math.max(1,Math.min(MAX_DURATION,Math.ceil(measured||fallback||5)))}
async function convertAudio(buffer,ext,fallback){const input=temp(`.${ext}`),output=temp('.ogg');try{await fs.writeFile(input,buffer);const {stderr}=await run(['-y','-i',input,'-vn','-map','0:a:0','-t',String(MAX_DURATION),'-af','aresample=48000:async=1:first_pts=0','-c:a','libopus','-b:a','48k','-ac','1','-ar','48000','-application','audio','-f','ogg',output],120000);const ogg=await fs.readFile(output);if(ogg.length<200)throw new Error('Audio kosong atau tidak terbaca.');return{ogg,seconds:secondsFrom(stderr,fallback)}}finally{await fs.unlink(input).catch(()=>{});await fs.unlink(output).catch(()=>{})}}
function visualFilter(style){
 if(style==='crop')return'scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=rgba,setsar=1'
 if(style==='blur')return'[0:v]split[bg][fg];[bg]scale=512:512:force_original_aspect_ratio=increase,crop=512:512,boxblur=22:2[bg2];[fg]scale=512:512:force_original_aspect_ratio=decrease[fg2];[bg2][fg2]overlay=(W-w)/2:(H-h)/2,format=rgba,setsar=1'
 if(style==='disc')return "scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=rgba,geq=lum='lum(X,Y)':a='if(lte((X-W/2)*(X-W/2)+(Y-H/2)*(Y-H/2),65000),255,0)',setsar=1"
 return'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1'
}

async function convertVisual(inputBuffer,filename,style='pas',animated=true,duration=MAX_DURATION,fps=10,quality=42,audioBuffer=null,audioExt='mp3'){
 const ext=(path.extname(filename||'').slice(1).toLowerCase().replace(/[^a-z0-9]/g,'')||'mp4').slice(0,8),input=temp('.'+ext),output=temp('.webp'),audioInput=audioBuffer?temp('.'+audioExt):null
 const reactive=['pulse','wave'].includes(style)&&Boolean(audioInput),motion=Boolean(animated||reactive)
 try{
  await fs.writeFile(input,inputBuffer);if(audioInput)await fs.writeFile(audioInput,audioBuffer)
  const rates=motion?[[Math.min(15,Math.max(5,fps)),48],[10,36],[7,25],[5,18]]:[[1,60]];let webp
  for(const[rate,q]of rates){
   const args=['-y'];if(!animated)args.push('-loop','1');args.push('-i',input);if(reactive)args.push('-i',audioInput);args.push('-t',String(motion?duration:1),'-an')
   if(reactive){
    const show=style==='wave'
     ? '[1:a]aformat=channel_layouts=mono,showwaves=s=512x140:mode=line:colors=white@0.9:rate=12,format=rgba[wave];[0:v]scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0,format=rgba[base];[base][wave]overlay=0:H-h-20:format=auto,format=rgba,setsar=1'
     : '[1:a]aformat=channel_layouts=mono,showwaves=s=512x512:mode=p2p:colors=white@0.75:rate=12,format=rgba[wave];[0:v]scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0,format=rgba[base];[base][wave]overlay=0:0:format=auto,format=rgba,setsar=1'
    args.push('-filter_complex',show+',fps='+rate)
   }else if(style==='blur')args.push('-filter_complex',visualFilter(style)+',fps='+rate);else args.push('-vf',visualFilter(style)+',fps='+rate)
   args.push('-c:v','libwebp','-lossless','0','-compression_level','4','-q:v',String(Math.min(q,quality||q)),'-loop','0',output)
   await run(args,150000);webp=await fs.readFile(output);if(webp.length<=900*1024)break
  }
  if(!webp?.length)throw new Error('Gagal membuat sticker dari media visual.');return webp
 }finally{await fs.unlink(input).catch(()=>{});if(audioInput)await fs.unlink(audioInput).catch(()=>{});await fs.unlink(output).catch(()=>{})}
}

async function executeJob(job,fields){
 try{
  job.status='processing';job.progress=5;job.message='Memvalidasi media.'
  const audio=fields.audio,visual=fields.visual;if(!audio?.data?.length||!visual?.data?.length)throw new Error('File audio dan visual wajib diunggah.')
  if(audio.data.length>30*1024*1024||visual.data.length>20*1024*1024)throw new Error('Audio maksimal 30 MB dan visual maksimal 20 MB.')
  const style=String(fields.style?.data?.toString()||'pas');if(!['pas','crop','blur','disc','pulse','wave'].includes(style))throw new Error('Gaya sticker tidak valid.')
  const duration=Math.max(1,Math.min(MAX_DURATION,Number(fields.duration?.data?.toString()||MAX_DURATION))),fps=Math.max(5,Math.min(15,Number(fields.fps?.data?.toString()||10)))
  const quality=String(fields.quality?.data?.toString()||'Standar')==='Tinggi'?60:42
  const motionVisual=/\.(gif|mp4|webm|mov|m4v|ogv)$/i.test(visual.filename)||/^video\//i.test(visual.contentType)||/gif/i.test(visual.contentType),animated=motionVisual||['pulse','wave'].includes(style)
  job.progress=15;job.message='Mengonversi audio ke OGG/Opus.'
  const ext=path.extname(audio.filename||'').slice(1).toLowerCase().replace(/[^a-z0-9]/g,'')||'mp3',converted=await convertAudio(audio.data,ext,duration)
  job.progress=55;job.message='Membuat WebP sticker.'
  const webp=await convertVisual(visual.data,visual.filename,style,animated,duration,fps,quality,audio.data,ext)
  job.progress=82;job.message='Mengirim sticker ke WhatsApp Channel.'
  const response=await fetch(`${BOT_BRIDGE.replace(/\/+$/,'')}/api/send-audio-sticker`,{method:'POST',headers:{authorization:`Bearer ${TOKEN}`,'content-type':'application/json'},body:JSON.stringify({webp:webp.toString('base64'),ogg:converted.ogg.toString('base64'),seconds:converted.seconds,animated,packname:fields.packname?.data?.toString()||'HutaoBot',author:fields.author?.data?.toString()||'HutaoBot Studio'}),signal:AbortSignal.timeout(90000)})
  const result=await response.json().catch(()=>({}));if(!response.ok||!result.ok)throw new Error(result.error||`WhatsApp Bridge HTTP ${response.status}`)
  job.status='sent';job.progress=100;job.message='Audio sticker berhasil dikirim ke WhatsApp Channel.';job.completedAt=new Date().toISOString()
 }catch(error){job.status='failed';job.progress=100;job.error=error?.message||'Pekerjaan gagal.';job.message=job.error;job.completedAt=new Date().toISOString()}
}
function pruneJobs(){const list=[...jobs.entries()].sort((a,b)=>String(a[1].createdAt).localeCompare(String(b[1].createdAt)));while(list.length>200){const[id,j]=list.shift();if(['sent','failed'].includes(j.status))jobs.delete(id);else break}}
const server=http.createServer(async(req,res)=>{
 const pathname=new URL(req.url||'/',`http://${req.headers.host||'localhost'}`).pathname
 if(req.method==='GET'&&pathname==='/health')return send(res,200,{ok:true,service:'hutao-audio-worker',queue:'serial',jobs:jobs.size,maxBytes:MAX_BYTES,maxDuration:MAX_DURATION})
 if(req.headers.authorization!==`Bearer ${TOKEN}`)return send(res,401,{ok:false,error:'Unauthorized'})
 if(req.method==='POST'&&['/v1/convert/audio','/v1/convert/video'].includes(pathname)){
  try{const input=await readBody(req,25*1024*1024),ext=String(req.headers['x-media-ext']||'mp4').replace(/[^a-z0-9]/gi,'').slice(0,8)||'mp4',fallback=Number(req.headers['x-fallback-seconds']||5)
   if(pathname.endsWith('/audio')){const a=await convertAudio(input,ext,fallback);return send(res,200,{ok:true,seconds:a.seconds,ogg:a.ogg.toString('base64')})}
   const animated=req.headers['x-animated']!=='0',[webp,a]=await Promise.all([convertVisual(input,`input.${ext}`,'pas',animated,MAX_DURATION,10,42),convertAudio(input,ext,fallback)])
   return send(res,200,{ok:true,seconds:a.seconds,webp:webp.toString('base64'),ogg:a.ogg.toString('base64')})
  }catch(error){return send(res,error.status||422,{ok:false,error:error.message||'Conversion gagal'})}
 }
 if(req.method==='POST'&&pathname==='/api/jobs'){
  try{const fields=parseMultipart(await readBody(req),req.headers['content-type']),id=crypto.randomUUID(),job={id,status:'queued',progress:0,message:'Menunggu antrean Worker.',createdAt:new Date().toISOString()};jobs.set(id,job);pruneJobs();const task=queue.catch(()=>{}).then(()=>executeJob(job,fields));queue=task.then(()=>undefined,()=>undefined);return send(res,202,{ok:true,jobId:id,status:job.status})}
  catch(error){return send(res,error.status||400,{ok:false,error:error.message||'Upload gagal.'})}
 }
 const match=pathname.match(/^\/api\/jobs\/([a-f0-9-]{36})$/i)
 if(req.method==='GET'&&match){const job=jobs.get(match[1]);return job?send(res,200,{ok:true,job:{...job}}):send(res,404,{ok:false,error:'Pekerjaan tidak ditemukan atau sudah kedaluwarsa.'})}
 return send(res,404,{ok:false,error:'Not found'})
})
server.listen(PORT,HOST,()=>console.log(`[HutaoBot Worker] Listening on ${HOST}:${PORT}; FFmpeg=${FFMPEG}; bridge=${BOT_BRIDGE}`))
process.on('SIGTERM',()=>server.close(()=>process.exit(0)))
process.on('SIGINT',()=>server.close(()=>process.exit(0)))
