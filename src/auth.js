import jwt from 'jsonwebtoken'; import bcrypt from 'bcryptjs';
export const hash=p=>bcrypt.hash(p,12); export const compare=(p,h)=>bcrypt.compare(p,h);
export const token=u=>jwt.sign({sub:u.id,role:u.role,status:u.status},process.env.JWT_SECRET,{expiresIn:'2h',issuer:'getliquidate'});
export function auth(req,res,next){try{const t=(req.headers.authorization||'').replace(/^Bearer\s+/i,'');if(!t)throw 0;req.user=jwt.verify(t,process.env.JWT_SECRET,{issuer:'getliquidate'});next()}catch{return res.status(401).json({error:'Authentication required'})}}
export const verified=(req,res,next)=>req.user.status==='verified'||req.user.role==='admin'?next():res.status(403).json({error:'Account verification required'});
export const admin=(req,res,next)=>req.user.role==='admin'?next():res.status(403).json({error:'Admin only'});