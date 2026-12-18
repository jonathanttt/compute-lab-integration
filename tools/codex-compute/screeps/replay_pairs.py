"""Screeps 經濟模擬回放的交接候選配對工具，使用 Windows x64、NVIDIA CUDA 驅動及 NumPy。
用法    python replay_pairs.py --check --out pairs.csv FILE.json [FILE2.json ...]
接受含 frames、controllers 的完整或 preview 回放。輸出每幀雙方候選數，可省略 --out。
僅估計畫面中的幾何與能源條件，無法判斷記憶裡的任務、當步是否已收貨或成交。
每個主房支援最多 24 位運輸者及 16 位控制器旁的工人。超過上限時中止，避免截斷。
"""
import argparse, csv, ctypes as C, json, re
from pathlib import Path
import numpy as np

KERNEL = b""".version 7.5
.target sm_80
.address_size 64
.visible .entry peer_flags(.param .u64 src, .param .u64 dst) {
 .reg .pred %p<7>;
 .reg .b32 %r<27>;
 .reg .b64 %rd<10>;
 ld.param.u64 %rd0,[src];
 ld.param.u64 %rd1,[dst];
 mov.u32 %r0,%ctaid.x;
 mov.u32 %r1,%tid.x;
 shr.u32 %r2,%r1,4;
 and.b32 %r3,%r1,15;
 mad.lo.u32 %r4,%r0,40,%r2;
 mad.lo.u32 %r5,%r0,40,%r3;
 mul.wide.u32 %rd2,%r4,4;
 mul.wide.u32 %rd3,%r5,4;
 add.u64 %rd4,%rd0,%rd2;
 add.u64 %rd5,%rd0,%rd3;
 ld.global.u32 %r6,[%rd4];
 ld.global.u32 %r7,[%rd5+96];
 and.b32 %r8,%r6,255;
 and.b32 %r9,%r7,255;
 bfe.u32 %r10,%r6,8,8;
 bfe.u32 %r11,%r7,8,8;
 sub.s32 %r12,%r8,%r9;
 sub.s32 %r13,%r10,%r11;
 abs.s32 %r14,%r12;
 abs.s32 %r15,%r13;
 max.s32 %r16,%r14,%r15;
 setp.le.s32 %p0,%r16,1;
 shr.u32 %r17,%r7,16;
 setp.le.u32 %p1,%r17,36;
 and.pred %p2,%p0,%p1;
 vote.sync.ballot.b32 %r18,%p2,0xffffffff;
 and.b32 %r19,%r1,31;
 setp.ne.u32 %p3,%r19,0;
 @%p3 bra END;
 shr.u32 %r20,%r1,5;
 mad.lo.u32 %r21,%r0,12,%r20;
 mul.wide.u32 %rd6,%r21,4;
 add.u64 %rd7,%rd1,%rd6;
 st.global.u32 [%rd7],%r18;
END:
 ret;
}"""
P, U, ref = C.c_void_p, C.c_uint64, C.byref

def match_cuda(packed):
    """Accept uint32[n,40]. Low two bytes are X and Y, upper half is worker energy."""
    n = len(packed)
    if not (0 < n < 2**24 and packed.shape == (n,40) and packed.dtype == np.uint32 and packed.flags.c_contiguous):
        raise ValueError("Expected contiguous uint32[n,40]")
    dll = C.WinDLL("nvcuda.dll", winmode=0x800)
    def cu(name, *args):
        code = getattr(dll, name)(*args)
        if code:
            err = C.c_char_p()
            dll.cuGetErrorString(code,ref(err))
            raise RuntimeError((name,code,err.value))
    cu("cuInit",0)
    dev = C.c_int()
    cu("cuDeviceGet",ref(dev),0)
    ctx, prev, module, kernel = P(), P(), P(), P()
    src, dst = U(), U()
    out = np.empty((n,12), dtype=np.uint32)
    cu("cuCtxGetCurrent",ref(prev))
    cu("cuDevicePrimaryCtxRetain",ref(ctx),dev)
    try:
        cu("cuCtxSetCurrent",ctx)
        cu("cuModuleLoadData",ref(module),C.c_char_p(KERNEL))
        cu("cuModuleGetFunction",ref(kernel),module,C.c_char_p(b"peer_flags"))
        cu("cuMemAlloc_v2",ref(src),C.c_size_t(packed.nbytes))
        cu("cuMemAlloc_v2",ref(dst),C.c_size_t(out.nbytes))
        args = (P*2)(C.addressof(src),C.addressof(dst))
        cu("cuMemcpyHtoD_v2",src,P(packed.ctypes.data),C.c_size_t(packed.nbytes))
        cu("cuLaunchKernel",kernel,n,1,1,384,1,1,0,P(),args,P())
        cu("cuMemcpyDtoH_v2",P(out.ctypes.data),dst,C.c_size_t(out.nbytes))
        return np.unpackbits(out.view(np.uint8),axis=1,bitorder="little").reshape(n,24,16)
    finally:
        if dst.value: dll.cuMemFree_v2(dst)
        if src.value: dll.cuMemFree_v2(src)
        if module.value: dll.cuModuleUnload(module)
        dll.cuCtxSetCurrent(prev)
        dll.cuDevicePrimaryCtxRelease_v2(dev)

def read_replays(files, check):
    data, labels, reference = [], [], []
    for path in files:
        sim=json.loads(path.read_text(encoding="utf-8-sig"))
        for frame in sim["frames"]:
            for owner,home in enumerate((0,8)):
                cx,cy=sim["controllers"][home]
                trucks,workers=[],[]
                for name,x,y,energy,side in frame["rooms"][home]["dots"]:
                    if side!=owner: continue
                    if not (0<=x<50 and 0<=y<50 and 0<=energy<=65535):
                        raise ValueError("Invalid coordinates or energy")
                    if re.match(r"^r?c[0-9]",name):
                        trucks.append((x,y))
                    if re.match(r"^[uw][0-9]",name) and max(abs(cx-x),abs(cy-y))<=3:
                        workers.append((x,y,energy))
                if len(trucks)>24 or len(workers)>16:
                    raise ValueError(f"{path} tick {frame['tick']} exceeds 24 x 16")
                row=[65535]*24+[4294967295]*16
                for j,(x,y) in enumerate(trucks): row[j]=x+(y<<8)
                for j,(x,y,e) in enumerate(workers): row[24+j]=x+(y<<8)+(e<<16)
                data.append(row)
                labels.append((path.stem,frame["tick"],owner,len(trucks),len(workers)))
                if check:
                    expected=np.zeros((24,16),np.uint8)
                    for i,(x,y) in enumerate(trucks):
                        for j,(a,b,e) in enumerate(workers):
                            expected[i,j]=e<=36 and max(abs(a-x),abs(b-y))<=1
                    reference.append(expected)
    return np.asarray(data,dtype=np.uint32),labels,reference

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("replays",nargs="+",type=Path)
    p.add_argument("--check",action="store_true",help="逐一與 CPU 的判斷比對")
    p.add_argument("--out",type=Path,help="建立新的 CSV，不覆寫舊檔")
    opt=p.parse_args()
    data,labels,oracle=read_replays(opt.replays,opt.check)
    matches=match_cuda(data)
    if opt.check: np.testing.assert_array_equal(matches,np.asarray(oracle))
    counts=matches.sum(axis=(1,2))
    if opt.out:
        with opt.out.open("x",encoding="utf-8-sig",newline="") as f:
            w=csv.writer(f)
            w.writerow(["replay","tick","side","carriers","workers","candidate_pairs"])
            for (name,tick,side,c,wk),count in zip(labels,counts):
                if name.lstrip().startswith(("=","+","-","@")): name="'"+name
                w.writerow([name,tick,side,c,wk,int(count)])
    print(f"CUDA rows={len(labels)} candidate_pairs={int(counts.sum())} CPU_check={opt.check}")
if __name__=="__main__":
    main()
