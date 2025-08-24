// static/modules/media.js
// Camera/upload helpers and /analyze integration
import { analyze } from 'api';
import { els, appendBubble } from 'ui';
import * as Board from 'board';

let stream;
export async function openCamera(){
  if(!els.cameraModal) return;
  els.cameraModal.showModal?.();
  stream = await navigator.mediaDevices.getUserMedia({ video:true, audio:false });
  els.cameraVideo.srcObject = stream;
  await els.cameraVideo.play();
}
export function closeCamera(){ try{ stream?.getTracks().forEach(t=>t.stop()); }catch{} els.cameraModal?.close?.(); }
export function captureAndSend(){
  const c=els.cameraCanvas, v=els.cameraVideo; const ctx=c.getContext('2d');
  c.width=v.videoWidth; c.height=v.videoHeight; ctx.drawImage(v,0,0,c.width,c.height);
  c.toBlob(async (blob)=>{ if(!blob) return; const fd=new FormData(); fd.append('file', blob, 'snapshot.png');
    const res=await analyze(fd); if(res.text) appendBubble('coach', res.text); if(res.board) Board.render(res.board);
  }, 'image/png');
}
export async function handleFile(file){
  const fd=new FormData(); fd.append('file', file);
  const res=await analyze(fd); if(res.text) appendBubble('coach', res.text); if(res.board) Board.render(res.board);
}