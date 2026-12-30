"""Focused fallback-only TAR packaging tests; no live artifacts or services."""
import importlib.util, io, os, pathlib, stat, subprocess, tarfile, tempfile, unittest
from pathlib import Path
spec=importlib.util.spec_from_file_location("pack_validator",Path(__file__).with_name("verify-fallback-package-tar.py"))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
def pack(root,archive,hard=True):
 # Exact production fallback packaging flags; no --dereference symlink option.
 listing=subprocess.check_output(["find",".","-mindepth","1","-printf","%P\\0"],cwd=root)
 args=["tar","--no-recursion"]
 if hard:args.append("--hard-dereference")
 subprocess.run([*args,"-czf",str(archive),"--null","-T","-"],input=listing,cwd=root,check=True)
def raw_tar(path,entries):
 with tarfile.open(path,"w:gz") as t:
  for name,kind,data,mode,pax in entries:
   info=tarfile.TarInfo(name);info.type=kind;info.mode=mode;info.size=len(data);info.pax_headers=pax;t.addfile(info,io.BytesIO(data))
class FallbackTarTests(unittest.TestCase):
 def test_esbuild_hardlink_materializes_two_regular_identical_executables(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d)/"package";a=root/"node_modules/@esbuild/linux-x64/bin/esbuild";b=root/"node_modules/esbuild/bin/esbuild";a.parent.mkdir(parents=True);b.parent.mkdir(parents=True)
   payload=b"synthetic executable\x00\x01";a.write_bytes(payload);a.chmod(0o755);os.link(a,b)
   self.assertEqual(a.stat().st_ino,b.stat().st_ino);old=Path(d)/"old.tgz";pack(root,old,hard=False)
   with self.assertRaisesRegex(m.UnsafeArchive,"member type"):m.validate(old,root)
   fixed=Path(d)/"fixed.tgz";pack(root,fixed);result=m.validate(fixed,root);self.assertEqual(result["regularFiles"],2)
   with tarfile.open(fixed,"r:gz") as tar:
    for p in (a,b):
     member=tar.getmember(p.relative_to(root).as_posix());self.assertIn(member.type,(tarfile.REGTYPE,tarfile.AREGTYPE));self.assertEqual(stat.S_IMODE(member.mode),0o755);self.assertEqual(tar.extractfile(member).read(),payload)
 def test_hard_dereference_does_not_follow_symlink(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d)/"package";root.mkdir();outside=Path(d)/"outside";outside.write_bytes(b"must-not-copy");(root/"symlink").symlink_to(outside)
   archive=Path(d)/"test.tgz";pack(root,archive)
   with tarfile.open(archive,"r:gz") as tar:self.assertTrue(tar.getmember("symlink").issym())
   with self.assertRaisesRegex(m.UnsafeArchive,"source package member type"):m.validate(archive,root)
 def test_archive_unsafe_types_and_paths_fail_before_matching(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d)/"package";root.mkdir();(root/"safe").write_bytes(b"safe")
   cases=[("hardlink","unsafe",tarfile.LNKTYPE,{},b""),("symlink","unsafe",tarfile.SYMTYPE,{},b""),("fifo","unsafe",tarfile.FIFOTYPE,{},b""),("contiguous","unsafe",tarfile.CONTTYPE,{},b""),("sparse","unsafe",tarfile.REGTYPE,{"GNU.sparse.unexpected":"1"},b""),("trailing","unsafe/",tarfile.REGTYPE,{},b""),("traversal","../unsafe",tarfile.REGTYPE,{},b""),("reserved",".git/config",tarfile.REGTYPE,{},b""),("drive","C:unsafe",tarfile.REGTYPE,{},b""),("control","unsafe"+chr(1),tarfile.REGTYPE,{},b""),("nonzero-dir","unsafe",tarfile.DIRTYPE,{},b"x")]
   for name,path,kind,pax,data in cases:
    with self.subTest(name=name):
     archive=Path(d)/(name+".tgz");raw_tar(archive,[(path,kind,data,0o644,pax)])
     with self.assertRaises(m.UnsafeArchive) as e:m.validate(archive,root)
     self.assertNotIn("unexpected archive member",str(e.exception),"unsafe archive path/type must fail before inventory comparison")
 def test_duplicate_ancestor_and_content_mode_mismatch(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d)/"package";root.mkdir();(root/"safe").write_bytes(b"safe");(root/"safe").chmod(0o755)
   for name,entries in [
    ("duplicate",[("safe",tarfile.REGTYPE,b"safe",0o755,{}),("safe",tarfile.REGTYPE,b"safe",0o755,{})]),
    ("ancestor",[("safe",tarfile.REGTYPE,b"safe",0o755,{}),("safe/child",tarfile.REGTYPE,b"x",0o644,{})]),
    ("mode",[("safe",tarfile.REGTYPE,b"safe",0o644,{})]),
    ("content",[("safe",tarfile.REGTYPE,b"fake",0o755,{})]),
    ("missing",[]),
   ]:
    archive=Path(d)/(name+".tgz");raw_tar(archive,entries)
    with self.subTest(name=name),self.assertRaises(m.UnsafeArchive):m.validate(archive,root)
if __name__=="__main__":unittest.main()
