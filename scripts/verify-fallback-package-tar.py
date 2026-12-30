#!/usr/bin/env python3
"""Fallback-only pre-upload archive proof. Reject unsafe types; compare exact package bytes and modes."""
import argparse, hashlib, os, pathlib, stat, tarfile
from pathlib import PurePosixPath
MAX_ARCHIVE=512*1024*1024
MAX_UNPACKED=1024*1024*1024
MAX_MEMBERS=20000
class UnsafeArchive(RuntimeError):pass
def need(value,msg):
 if not value:raise UnsafeArchive("Fallback package TAR held: "+msg)
def validate(archive,root):
 archive=pathlib.Path(archive);root=pathlib.Path(root)
 need(archive.is_file() and not archive.is_symlink() and 0<archive.stat().st_size<=MAX_ARCHIVE,"archive missing or oversized")
 need(root.is_dir() and not root.is_symlink(),"source package root unsafe")
 expected={}
 for p in root.rglob("*"):
  rel=p.relative_to(root).as_posix();info=p.lstat()
  need(not p.is_symlink() and (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)),"source package member type unsafe")
  expected[rel]=info
  need(len(expected)<=MAX_MEMBERS,"source package member count exceeds bound")
 seen={};ancestors=set();total=0;count=0
 with tarfile.open(archive,"r:gz") as tar:
  for m in tar:
   count+=1;total+=m.size
   need(count<=MAX_MEMBERS and 0<=m.size and total<=MAX_UNPACKED,"archive content bounds exceeded")
   need(m.type in (tarfile.REGTYPE,tarfile.AREGTYPE,tarfile.DIRTYPE) and m.sparse is None and not any(k.startswith("GNU.sparse") for k in m.pax_headers),"archive member type or sparse metadata unsafe")
   is_dir=m.type==tarfile.DIRTYPE
   need(not is_dir or m.size==0,"nonempty archive directory")
   raw=m.name
   need(isinstance(raw,str) and 0<len(raw.encode("utf-8"))<=4096 and not any(ord(c)<32 or ord(c)==127 for c in raw),"archive path length or control unsafe")
   if is_dir and raw.endswith("/"):raw=raw[:-1]
   parts=raw.split("/")
   need(not raw.startswith("/") and not any(not p or p in (".","..") or p.casefold()==".git" or len(p.encode("utf-8"))>255 or ":" in p or chr(92) in p for p in parts),"archive path unsafe")
   canonical=PurePosixPath(raw).as_posix()
   need(canonical==raw and canonical not in seen,"duplicate or noncanonical archive path")
   parents=["/".join(parts[:i]) for i in range(1,len(parts))]
   need(not any(p in seen and not seen[p] for p in parents),"archive parent is not directory")
   need(is_dir or canonical not in ancestors,"archive file shadows existing directory")
   seen[canonical]=is_dir;ancestors.update(parents)
   info=expected.get(canonical);need(info is not None,"unexpected archive member")
   p=root.joinpath(*parts);current=p.lstat()
   need(not p.is_symlink() and current.st_ino==info.st_ino and current.st_dev==info.st_dev and current.st_mode==info.st_mode and current.st_size==info.st_size and current.st_mtime_ns==info.st_mtime_ns,"source package member changed")
   need(is_dir==stat.S_ISDIR(info.st_mode) and stat.S_IMODE(m.mode)==stat.S_IMODE(info.st_mode),"archive type/mode differs from source")
   if not is_dir:
    need(m.size==info.st_size,"archive regular member size differs from source")
    archived=tar.extractfile(m);need(archived is not None,"archive regular member unreadable")
    with p.open("rb") as f:
     source_hash=hashlib.file_digest(f,"sha256").hexdigest()
    with archived:
     archive_hash=hashlib.file_digest(archived,"sha256").hexdigest()
    need(source_hash==archive_hash,"archive regular member bytes differ from source")
 need(set(seen)==set(expected),"archive/source inventory differs")
 return {"members":count,"regularFiles":sum(not v for v in seen.values()),"directories":sum(seen.values())}
def main():
 p=argparse.ArgumentParser();p.add_argument("--archive",required=True,type=pathlib.Path);p.add_argument("--source",required=True,type=pathlib.Path);a=p.parse_args()
 result=validate(a.archive,a.source);print("PASS fallback-only regular/directory TAR, exact source bytes and modes:",result)
if __name__=="__main__":main()
