import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import path from 'node:path';
const F='/home/Alucard/Projects/clip-lab/ceiling/fonts/';
for (const [f,n] of [['Inter-Light-static.ttf','IL'],['Inter-Bold-static.ttf','IB'],['Inter-Regular-static.ttf','IR'],['Inter-SemiBold-static.ttf','IS']]) {
  try { GlobalFonts.registerFromPath(path.join(F,f), n); } catch(e){ console.log('fontfail',f,e.message); }
}
const c=createCanvas(400,200); const x=c.getContext('2d');
x.fillStyle='#123'; x.fillRect(0,0,400,200);
x.filter='blur(8px)'; console.log('filter prop:', x.filter);
x.filter='none';
x.shadowColor='rgba(0,0,0,0.6)'; x.shadowBlur=20; x.fillStyle='#fff'; x.fillRect(50,50,100,60); x.shadowBlur=0;
x.font='30px IB'; x.fillStyle='#fff'; x.fillText('Walk Kodak', 60, 160);
const buf=c.toBuffer('image/png'); console.log('png bytes', buf.length);
console.log('fonts inter ok:', GlobalFonts.has ? GlobalFonts.has('IB') : 'n/a');
