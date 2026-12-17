import http from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import ffmpegStatic from 'ffmpeg-static'

const execFileAsync = promisify(execFile)
const TOKEN = String(process.env.HUTAOBOT_WORKER_TOKEN || '').trim()
const PORT = Number(process.env.HUTAOBOT_WORKER_PORT || process.env.PORT || 18787)
const HOST = process.env.HUTAOBOT_WORKER_HOST || '127.0.0.1'
const FFMPEG = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg'
const MAX_BYTES = 25 * 1024 * 1024
const MAX_DURATION = Math.max(1, Math.min(60, Number(process.env.HUTAOBOT_MAX_DURATION || 25)))
let queue = Promise.resolve()

if (!TOKEN) {
  console.error('[HutaoBot Worker] HUTAOBOT_WORKER_TOKEN tidak disediakan oleh Panel-Kyamz.')
  process.exit(1)
}

const temp = ext => path.join(os.tmpdir(), `hutao-worker-${crypto.randomBytes(10).toString('hex')}${ext}`)
async function run(args, timeout=150000) {
  try { return await execFileAsync(FFMPEG, args, { timeout, maxBuffer: 64*1024*1024 }) }
  catch (e) { throw new Error(String(e.stderr || e.message || 'FFmpeg gagal').slice(-900)) }
}
async function readBody(req) {
  const chunks=[]; let size=0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BYTES) throw Object.assign(new Error('Ukuran media maksimal 25 MB.'), {status:413})
    chunks.push(chunk)
  }
  if (!size) throw Object.assign(new Error('Body media kosong.'), {status:400})
  return Buffer.concat(chunks)
}
function secondsFrom(stderr, fallback) {
  const hits=[...String(stderr||'').matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)]
  const last=hits.at(-1)
  const measured=last ? Number(last[1])*3600+Number(last[2])*60+Number(last[3]) : Number(fallback||5)
  return Math.max(1,Math.min(MAX_DURATION,Math.ceil(measured||fallback||5)))
}
async function convertAudio(inputBuffer, ext, fallback) {
  const input=temp(`.${ext}`), output=temp('.ogg')
  try {
    await fs.writeFile(input,inputBuffer)
    const {stderr}=await run(['-y','-i',input,'-vn','-map','0:a:0','-t',String(MAX_DURATION),'-af','aresample=48000:async=1:first_pts=0','-c:a','libopus','-b:a','48k','-ac','1','-ar','48000','-application','audio','-f','ogg',output],120000)
    const ogg=await fs.readFile(output)
    if (ogg.length<200) throw new Error('Audio kosong atau tidak terbaca.')
    return {ogg,seconds:secondsFrom(stderr,fallback)}
  } finally { await fs.unlink(input).catch(()=>{}); await fs.unlink(output).catch(()=>{}) }
}
async function convertVideo(inputBuffer, animated) {
  const input=temp('.mp4'), output=temp('.webp')
  try {
    await fs.writeFile(input,inputBuffer)
    const profiles=animated ? [[12,48],[10,42],[8,34],[6,25],[5,18]] : [[1,60]]
    let webp
    for (const [fps,q] of profiles) {
      await run(['-y','-i',input,'-t',String(MAX_DURATION),'-an','-vf',`fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1`,'-c:v','libwebp','-lossless','0','-compression_level','4','-q:v',String(q),'-loop','0',output],150000)
      webp=await fs.readFile(output)
      if (webp.length<=900*1024) break
    }
    if (!webp?.length) throw new Error('Gagal membuat sticker dari video.')
    return webp
  } finally { await fs.unlink(input).catch(()=>{}); await fs.unlink(output).catch(()=>{}) }
}
function send(res,status,payload) {
  const body=Buffer.from(JSON.stringify(payload))
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','content-length':body.length,'cache-control':'no-store'})
  res.end(body)
}
const server=http.createServer((req,res)=>{
  if (req.method==='GET' && req.url==='/health') return send(res,200,{ok:true,service:'hutao-audio-worker',queue:'serial',maxBytes:MAX_BYTES,maxDuration:MAX_DURATION})
  if (req.headers.authorization!==`Bearer ${TOKEN}`) return send(res,401,{ok:false,error:'Unauthorized'})
  const mode=req.url?.split('?')[0]
  if (req.method!=='POST' || !['/v1/convert/audio','/v1/convert/video'].includes(mode)) return send(res,404,{ok:false,error:'Not found'})
  const job=queue.catch(()=>{}).then(async()=>{
    const input=await readBody(req)
    const ext=String(req.headers['x-media-ext']||'mp4').replace(/[^a-z0-9]/gi,'').slice(0,8)||'mp4'
    const fallback=Number(req.headers['x-fallback-seconds']||5)
    if (mode.endsWith('/audio')) {
      const result=await convertAudio(input,ext,fallback)
      return {ok:true,seconds:result.seconds,ogg:result.ogg.toString('base64')}
    }
    const webp=await convertVideo(input,req.headers['x-animated']!=='0')
    const audio=await convertAudio(input,'mp4',fallback)
    return {ok:true,seconds:audio.seconds,webp:webp.toString('base64'),ogg:audio.ogg.toString('base64')}
  })
  queue=job.then(()=>undefined,()=>undefined)
  job.then(data=>send(res,200,data)).catch(error=>send(res,error.status||422,{ok:false,error:error.message||'Conversion gagal'}))
})
server.listen(PORT,HOST,()=>console.log(`[HutaoBot Worker] Listening on ${HOST}:${PORT}; FFmpeg=${FFMPEG}`))
process.on('SIGTERM',()=>server.close(()=>process.exit(0)))
process.on('SIGINT',()=>server.close(()=>process.exit(0)))
