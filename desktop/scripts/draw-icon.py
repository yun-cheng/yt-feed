# Draws assets/icon.png, the app icon (needs numpy): python3 scripts/draw-icon.py assets/icon.png
import numpy as np, zlib, struct, sys
N=1024; S=3  # supersampling
n=N*S
y,x=np.mgrid[0:n,0:n].astype(np.float32)/S+0.5/S
def rrect(cx,cy,w,h,r):
    qx=np.abs(x-cx)-(w/2-r); qy=np.abs(y-cy)-(h/2-r)
    return np.hypot(np.maximum(qx,0),np.maximum(qy,0))+np.minimum(np.maximum(qx,qy),0)-r
def tri(pts, r):
    # rounded triangle: distance to polygon minus r
    d=np.full(x.shape,1e9,np.float32); pos=np.ones(x.shape,bool); neg=np.ones(x.shape,bool)
    for i in range(3):
        (ax,ay),(bx,by)=pts[i],pts[(i+1)%3]
        ex,ey=bx-ax,by-ay; px,py=x-ax,y-ay
        t=np.clip((px*ex+py*ey)/(ex*ex+ey*ey),0,1)
        d=np.minimum(d,np.hypot(px-t*ex,py-t*ey))
        c=(ex*py-ey*px); pos&=c>0; neg&=c<0
    return np.where(pos|neg,-d,d)-r
img=np.zeros((n,n,4),np.float32)
def paint(dist,color,alpha=1.0):
    a=np.clip(0.5-dist,0,1)*alpha
    c=np.array(color,np.float32)
    for k in range(3): img[...,k]=img[...,k]*(1-a)+c[k]*a
    img[...,3]=img[...,3]*(1-a)+a
# shadow
# body with vertical gradient
body=rrect(512,512,824,824,186)
t=np.clip((y-100)/824,0,1)[...,None]
top=np.array([0.20,0.22,0.52]); bot=np.array([0.07,0.08,0.22])
grad=top*(1-t)+bot*t
a=np.clip(0.5-body,0,1)[...,None]
img[...,:3]=img[...,:3]*(1-a)+grad*a
img[...,3]=img[...,3]*(1-a[...,0])+a[...,0]
# play triangle (coral)
paint(tri([(268,352),(268,672),(498,512)],30),(1.0,0.48,0.35))
# three lines (white), right side
for cy in (372,512,652):
    paint(rrect(667,cy,200,58,29),(0.96,0.96,0.98))
img=img.reshape(N,S,N,S,4).mean(axis=(1,3))
# un-premultiply-ish: colors were composited over black where alpha<1 (shadow only)
rgba=(np.clip(img,0,1)*255+0.5).astype(np.uint8)
raw=b''.join(b'\x00'+rgba[r].tobytes() for r in range(N))
def chunk(t,d): return struct.pack('>I',len(d))+t+d+struct.pack('>I',zlib.crc32(t+d)&0xffffffff)
png=b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',N,N,8,6,0,0,0))+chunk(b'IDAT',zlib.compress(raw,9))+chunk(b'IEND',b'')
open(sys.argv[1],'wb').write(png)
